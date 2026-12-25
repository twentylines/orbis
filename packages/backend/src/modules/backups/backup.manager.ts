import { syncDirectory, syncFile } from '@/common/sync-directory';
import { absent } from '@/common/read-private-file';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { sanitizeFilename } from '@/common/helpers/file-helpers';
import { ArchiveService, type ArchiveEntry } from '@/core/archive/archive.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { BadRequestException, ConflictException, Injectable, type OnModuleInit } from '@nestjs/common';
import { appInfoSchema } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import { type } from 'arktype';
import type { AppJobContext } from '../app-lifecycle/services/app-job.service';
import { AppFilesManager } from '../apps/app-files-manager';
import { type AppMigrationLedger, appMigrationLedgerSchema } from '../apps/app-migration-ledger';
import { AppsRepository } from '../apps/apps.repository';
import { requireAppBackupCapacity } from './backup-capacity';
import { type RestoreRequest, RestoreTransaction } from './restore-transaction';
import { removeRuntipiLeftovers, type RuntipiRecovery, undoRuntipiRestore } from './runtipi-recovery';
import { validateArchiveLinks, validateBackupTree } from './backup-links';
import { copyStableBackupFile, copyStableBackupTree } from './stable-backup-copy';
import { BackupStagingCleanup } from './backup-staging-cleanup';

const ledgerFile = 'orbis-app-migrations.json';
const runtipiLedgerFile = 'runtipi-migrations.json';
const maxLedgerBytes = 48 * 1024;
const backupLedgerSchema = type({ version: '1', appUrn: 'string', ledger: appMigrationLedgerSchema }).onUndeclaredKey('reject');
const runtipiLedgerSchema = type({ version: '1', initialized: 'boolean', migrationIds: 'string[]' }).onUndeclaredKey('reject');

function withinArchive(entryPath: string) {
  const normalized = path.posix.normalize(entryPath.replace(/^(\.\/)+/, ''));
  if (path.posix.isAbsolute(entryPath) || normalized === '..' || normalized.startsWith('../'))
    throw new Error('Backup contains unsupported file types');
  return normalized;
}

@Injectable()
export class BackupManager implements OnModuleInit {
  private readonly restoreTransaction: RestoreTransaction;
  private readonly stagingCleanup: BackupStagingCleanup;

  constructor(
    private readonly archiveManager: ArchiveService,
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly filesystem: FilesystemService,
    private readonly appFilesManager: AppFilesManager,
    private readonly appsRepository: AppsRepository,
  ) {
    this.stagingCleanup = new BackupStagingCleanup(() => config.get('directories').dataDir, logger);
    this.restoreTransaction = new RestoreTransaction(
      filesystem,
      logger,
      () => path.join(config.get('directories').dataDir, 'state', 'app-restores'),
      (appUrn) => this.restoreLocations(appUrn),
      (appUrn, migration) => this.settleRestoredApp(appUrn, migration),
    );
  }

  async onModuleInit() {
    await this.stagingCleanup.recover();
    await this.stagingCleanup.removeAbandoned();
  }

  public getPendingRestores = () => this.restoreTransaction.pendingApps();
  public discardRestore = (appUrn: AppUrn) => this.restoreTransaction.discard(appUrn);
  public hasPendingOrbisRestore = (appUrn: AppUrn) => this.restoreTransaction.isPending(appUrn);

  public async getRuntipiRecoveries() {
    return ((await this.appsRepository.getRuntipiRecoveries()) ?? []).filter(({ restore, migration, unreadable }) => {
      // Any other phase already decided which files are right and only left the others behind.
      return restore?.phase === 'prepared' || migration || unreadable;
    });
  }

  public async getRuntipiRecovery(appUrn: AppUrn) {
    return (await this.getRuntipiRecoveries()).find(({ urn }) => urn === appUrn);
  }

  public async hasPendingRestore(appUrn: AppUrn) {
    return (await this.hasPendingOrbisRestore(appUrn)) || Boolean(await this.getRuntipiRecovery(appUrn));
  }

  /** Removes what a finished restore left behind, and says whether it was this one. The app may keep running meanwhile. */
  public async finishRestore(appUrn: AppUrn, restore?: RestoreRequest) {
    return !(await this.hasPendingOrbisRestore(appUrn)) && (await this.restoreTransaction.recover(appUrn, restore));
  }

  /** Says whether this very restore had already replaced the app when it was interrupted. An unfinished update of Runtipi goes back to its backup, unless something else replaces the app anyway. */
  public async recoverRestore(appUrn: AppUrn, replaceable = false, restore?: RestoreRequest) {
    const replaced = await this.restoreTransaction.recover(appUrn, restore);
    const runtipi = await this.getRuntipiRecovery(appUrn);
    if (!runtipi) return replaced;
    if (runtipi.unreadable && !replaceable)
      throw new Error(
        'Runtipi left a restore or update of this app unfinished, and its record is unreadable. Restore a backup or uninstall the app.',
      );
    if (runtipi.restore?.phase === 'prepared') {
      try {
        await undoRuntipiRestore(runtipi.restore, this.restoreDestinations(appUrn));
        await this.settleRestoredApp(appUrn);
        await this.appsRepository.settleRuntipiRestore(runtipi.id);
        await this.clearRuntipiRestore({ ...runtipi, restore: { ...runtipi.restore, phase: 'recovered' } });
      } catch (error) {
        if (!replaceable) throw error;
        this.logger.warn(`${appUrn} is replaced although Runtipi left an unclear restore of it. Every copy was kept.`, error);
      }
    }
    if (runtipi.migration && !replaceable) {
      const { backupFilename, migrationIds } = runtipi.migration;
      await this.restoreApp(appUrn, backupFilename, { id: 'runtipi', replaced: async () => undefined }).catch((error) => {
        throw new Error(
          `Runtipi was interrupted while updating this app (${migrationIds.join(', ')}). Its backup ${backupFilename} could not be restored (${error instanceof Error ? error.message : String(error)}). Restore another backup or uninstall the app.`,
          { cause: error },
        );
      });
    }
    return replaced;
  }

  /** Files that a finished restore of Runtipi only had to delete. */
  public async removeRuntipiLeftovers() {
    for (const runtipi of (await this.appsRepository.getRuntipiRecoveries()) ?? [])
      if (runtipi.restore && runtipi.restore.phase !== 'prepared') await this.clearRuntipiRestore(runtipi);
  }

  private async clearRuntipiRestore({ id, urn, restore }: RuntipiRecovery) {
    if (!restore) return;
    try {
      await removeRuntipiLeftovers(restore, this.restoreDestinations(urn as AppUrn));
    } catch (error) {
      this.logger.warn(`Runtipi left files of a finished restore of ${urn} behind that could not be removed.`, error);
      return;
    }
    await this.appsRepository.forgetRuntipiRestore(id);
  }

  private restoreLocations(appUrn: AppUrn) {
    const { appDataDir, appInstalledDir } = this.appFilesManager.getAppPaths(appUrn);
    return { 'app-data': appDataDir, app: appInstalledDir, 'user-config': this.getBackupPaths(appUrn).userConfigDir };
  }

  private restoreDestinations = (appUrn: AppUrn) => Object.values(this.restoreLocations(appUrn)).map((directory) => path.resolve(directory));

  private async settleRestoredApp(
    appUrn: AppUrn,
    { migration, tipiVersion }: { migration?: { appId: number; ledger: AppMigrationLedger }; tipiVersion?: number } = {},
  ) {
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (migration && app?.id !== migration.appId) throw new Error('Restore application identity changed');
    if (!app) return;
    const version = tipiVersion ?? (await this.appFilesManager.getInstalledAppInfo(appUrn))?.tipi_version;
    const data = { status: 'stopped' as const, ...(typeof version === 'number' ? { version } : {}) };
    if (migration) await this.appsRepository.replaceMigrationLedger(app.id, migration.ledger, data);
    else await this.appsRepository.updateAppById(app.id, data);
  }

  private getBackupPaths(appUrn: AppUrn) {
    const { dataDir } = this.config.get('directories');
    const { appStoreId, appName } = extractAppUrn(appUrn);

    return {
      appName,
      appStoreId,
      backupDir: path.join(dataDir, 'backups', appStoreId, appName),
      userConfigDir: path.join(dataDir, 'user-config', appStoreId, appName),
    };
  }

  private getValidatedBackupFilename(filename: string) {
    const sanitizedFilename = sanitizeFilename(filename);

    if (sanitizedFilename !== filename || !sanitizedFilename.endsWith('.tar.gz')) {
      throw new Error('Invalid backup filename');
    }

    return sanitizedFilename;
  }

  private getBackupFilePath(appUrn: AppUrn, filename: string) {
    const { backupDir } = this.getBackupPaths(appUrn);
    const sanitizedFilename = this.getValidatedBackupFilename(filename);

    return {
      backupDir,
      sanitizedFilename,
      backupPath: this.filesystem.getSafeFilePath(path.join(backupDir, sanitizedFilename)),
    };
  }

  public backupApp = async (
    appUrn: AppUrn,
    snapshotReady?: () => Promise<void>,
    job?: AppJobContext,
    naming?: (filename: string) => Promise<void>,
    /** What the data went through, if the database does not say it yet. */
    knownLedger?: AppMigrationLedger,
  ) => {
    job?.check();
    if (await this.hasPendingRestore(appUrn)) throw new Error('Recover the interrupted restore before creating another backup');
    const { appName, appStoreId, backupDir, userConfigDir } = this.getBackupPaths(appUrn);
    const backupName = `${appName}-${appStoreId}-${Date.now()}-${randomUUID()}`;

    const tempDir = await this.filesystem.createTempDirectory(path.join(tmpdir(), `${appUrn}-`));

    if (!tempDir) {
      throw new Error('Failed to create temp directory');
    }

    const contentDir = path.join(tempDir, 'content');
    const archivePath = path.join(tempDir, 'backup.tar.gz');
    let pendingPath: string | undefined;

    try {
      await fs.promises.chmod(tempDir, 0o700);
      this.logger.info('Copying files to backup location...');
      await job?.progress('copying');

      if (!(await this.filesystem.createDirectory(contentDir))) {
        throw new Error('The backup staging directory could not be created');
      }

      const { appDataDir, appInstalledDir } = this.appFilesManager.getAppPaths(appUrn);

      const copyOptions = { signal: job?.signal, check: job ? () => job.check() : undefined };
      await copyStableBackupTree(appDataDir, path.join(contentDir, 'app-data'), copyOptions);
      await copyStableBackupTree(appInstalledDir, path.join(contentDir, 'app'), copyOptions);

      const userConfig = await fs.promises.lstat(this.filesystem.getSafeFilePath(userConfigDir)).catch(absent);
      if (userConfig?.isDirectory()) {
        this.logger.info('Including user configuration in backup...');
        await copyStableBackupTree(userConfigDir, path.join(contentDir, 'user-config'), copyOptions);
      } else if (userConfig) {
        throw new Error('User configuration is not a readable directory');
      }

      const app = await this.appsRepository.getAppByUrn(appUrn);
      if (app) {
        const ledger = appMigrationLedgerSchema.assert(knownLedger ?? (await this.appsRepository.getMigrationLedger(app.id)));
        // Runtipi refuses an archive with anything it does not know, so this is its own file.
        const saved: typeof runtipiLedgerSchema.infer = { version: 1, initialized: ledger.baselined, migrationIds: ledger.migrationIds };
        await fs.promises.writeFile(path.join(contentDir, runtipiLedgerFile), JSON.stringify(saved), { flag: 'wx', mode: 0o600 });
      }

      // Every mutable input is now captured. Compression only reads this private copy.
      job?.check();
      await snapshotReady?.();
      job?.check();

      this.logger.info('Creating archive...');
      await job?.progress('archiving');

      const { stdout, stderr } = job
        ? await this.archiveManager.createTarGz(contentDir, archivePath, job.signal)
        : await this.archiveManager.createTarGz(contentDir, archivePath);
      job?.check();
      this.logger.debug('--- archiveManager.createTarGz ---');
      this.logger.debug('stderr:', stderr);
      this.logger.debug('stdout:', stdout);
      if (stderr.trim()) {
        throw new Error('The backup archive could not be created completely');
      }
      await fs.promises.chmod(archivePath, 0o600);

      this.logger.info('Moving archive to backup directory...', backupDir);
      await job?.progress('saving');

      if (!(await this.filesystem.createDirectory(backupDir))) {
        throw new Error('The backup directory could not be created');
      }
      pendingPath = this.filesystem.getSafeFilePath(path.join(backupDir, `.${backupName}.partial`));
      if (!(await this.filesystem.copyFile(archivePath, pendingPath))) {
        throw new Error('The backup archive could not be saved');
      }
      job?.check();
      this.validateRestoreArchiveEntries(await this.archiveManager.listTarGz(pendingPath, job?.signal));
      const { backupPath, sanitizedFilename } = this.getBackupFilePath(appUrn, `${backupName}.tar.gz`);
      await job?.seal();
      // What this backup saves may be removed right after it.
      await syncFile(pendingPath);
      await naming?.(sanitizedFilename);
      await fs.promises.rename(pendingPath, backupPath);
      // Up to the data directory, because these folders can be new as well.
      for (const directory of ['.', '..', '../..', '../../..']) await syncDirectory(path.join(backupDir, directory));

      this.logger.info('Backup completed!');
    } finally {
      if (pendingPath) await this.stagingCleanup.dispose(appUrn, 'partial', pendingPath);
      await this.stagingCleanup.dispose(appUrn, 'snapshot', tempDir);
    }
  };

  public restoreApp = async (appUrn: AppUrn, filename: string, restore?: RestoreRequest) => {
    const { backupDir, backupPath: archive } = this.getBackupFilePath(appUrn, filename);

    if (!archive.startsWith(backupDir)) {
      throw new Error('Invalid backup file path');
    }

    this.logger.info('Restoring app from backup...');

    // Verify the app has a backup
    if (!(await this.filesystem.isFile(archive))) {
      throw new Error('The backup file does not exist');
    }

    const archiveDirectory = await fs.promises.mkdtemp(path.join(tmpdir(), `${appUrn}-restore-`));
    try {
      await fs.promises.chmod(archiveDirectory, 0o700);
      const stableArchive = path.join(archiveDirectory, 'backup.tar.gz');
      await copyStableBackupFile(archive, stableArchive, { beforeWrite: (size) => requireAppBackupCapacity(archiveDirectory, size) });
      let expandedBytes = 0n;
      const entries = await this.archiveManager.listTarGz(stableArchive, undefined, (entry) => {
        expandedBytes += BigInt(entry.size);
      });
      this.validateRestoreArchiveEntries(entries);
      const runtipiEntry = entries.find((entry) => withinArchive(entry.path) === runtipiLedgerFile);
      let runtipiLedger: AppMigrationLedger | undefined;
      if (runtipiEntry) {
        const config = entries.find((entry) => withinArchive(entry.path) === 'app/config.json');
        await this.validateArchivedAppConfig(appUrn, stableArchive, config);
        runtipiLedger = await this.readRuntipiLedger(stableArchive, runtipiEntry);
      }
      await this.restoreTransaction.replace(
        appUrn,
        async (restoreDir) => {
          await requireAppBackupCapacity(restoreDir, expandedBytes, entries.length);
          this.logger.info('Extracting archive...');
          const { stderr, stdout } = await this.archiveManager.extractTarGz(stableArchive, restoreDir);
          this.logger.debug('--- archiveManager.extractTarGz ---');
          this.logger.debug('stderr:', stderr);
          this.logger.debug('stdout:', stdout);
          if (stderr.trim()) throw new Error('The backup archive could not be extracted completely');

          await validateBackupTree(path.join(restoreDir, 'app-data'));
          await validateBackupTree(path.join(restoreDir, 'app'));
          const userConfig = path.join(restoreDir, 'user-config');
          if (await this.filesystem.pathExists(userConfig)) await validateBackupTree(userConfig);

          const info = await this.appFilesManager.getInstalledAppInfo(appUrn, path.join(restoreDir, 'app'), { includeDescription: false });
          if (!info) throw new Error('This backup has no readable app configuration, so the app could not run from it. Nothing was changed.');

          const ledgerPath = path.join(restoreDir, ledgerFile);
          const metadata = await fs.promises.lstat(ledgerPath).catch(absent);
          const app = await this.appsRepository.getAppByUrn(appUrn);
          let migration: { appId: number; ledger: AppMigrationLedger } | undefined;
          if (metadata) {
            if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > maxLedgerBytes || !app) {
              throw new Error('Invalid application migration ledger in backup');
            }
            const saved = backupLedgerSchema.assert(JSON.parse(await fs.promises.readFile(ledgerPath, 'utf8')));
            if (saved.appUrn !== appUrn) throw new Error('Application migration ledger belongs to another application');
            migration = { appId: app.id, ledger: saved.ledger };
          } else if (runtipiLedger) {
            if (!app) throw new Error('The application must exist to restore its migration history');
            migration = { appId: app.id, ledger: runtipiLedger };
          } else if (app) {
            const ledger = await this.appsRepository.getMigrationLedger(app.id);
            if (ledger.migrationIds.length) throw new Error('This backup predates the application migration history');
            migration = { appId: app.id, ledger: { baselined: false, migrationIds: [] } };
          }
          return {
            migration,
            tipiVersion: info.tipi_version,
            'app-data': path.join(restoreDir, 'app-data'),
            app: path.join(restoreDir, 'app'),
            'user-config': (await this.filesystem.isDirectory(userConfig)) ? userConfig : null,
          };
        },
        restore,
      );
    } finally {
      await this.stagingCleanup.dispose(appUrn, 'restore', archiveDirectory);
    }
  };

  private validateRestoreArchiveEntries(entries: ArchiveEntry[]) {
    validateArchiveLinks(entries, withinArchive);
    let hasLedger = false;
    for (const entry of entries) {
      const entryPath = withinArchive(entry.path).replace(/\/$/, '');

      if (entryPath !== ledgerFile && entryPath !== runtipiLedgerFile) continue;
      if (entry.type !== '-') throw new Error('Invalid application migration ledger in backup');
      if (hasLedger) throw new Error('Backup contains conflicting application migration ledgers');
      hasLedger = true;
    }
  }

  private async validateArchivedAppConfig(appUrn: AppUrn, source: string, entry: ArchiveEntry | undefined, signal?: AbortSignal) {
    if (!entry || entry.type !== '-') throw new Error('Missing app configuration');
    const config = JSON.parse(await this.archiveManager.readTarConfig(source, entry.path, signal));
    const parsed = appInfoSchema({ ...config, urn: appUrn });
    if (parsed instanceof type.errors || parsed.id !== extractAppUrn(appUrn).appName) throw new Error('Invalid app configuration');
  }

  private async readRuntipiLedger(source: string, entry: ArchiveEntry, signal?: AbortSignal): Promise<AppMigrationLedger> {
    const content = await this.archiveManager.readTarConfig(source, entry.path, signal);
    if (Buffer.byteLength(content) > maxLedgerBytes) throw new Error('Invalid application migration ledger in backup');
    const { initialized, migrationIds } = runtipiLedgerSchema.assert(JSON.parse(content));
    return appMigrationLedgerSchema.assert({ baselined: initialized, migrationIds });
  }

  /**
   * Delete a backup file
   * @param appUrn - The app id
   * @param filename - The filename of the backup
   */
  public async deleteBackup(appUrn: AppUrn, filename: string) {
    const { backupPath } = this.getBackupFilePath(appUrn, filename);

    if (await this.filesystem.pathExists(backupPath)) {
      await this.filesystem.removeFile(backupPath);
    }
  }

  /**
   * Clean up old backups based on retention policy
   * @param appUrn - The app id
   * @param maxBackups - Maximum number of backups to keep (0 means no limit)
   */
  public async cleanupOldBackups(appUrn: AppUrn, maxBackups: number) {
    if (!maxBackups) {
      return;
    }

    const backups = await this.listBackupsByAppId(appUrn);

    if (backups.length <= maxBackups) {
      return;
    }

    backups.sort((a, b) => b.date - a.date);

    const backupsToDelete = backups.slice(maxBackups);
    this.logger.info(`Cleaning up ${backupsToDelete.length} old backup(s) for ${appUrn}...`);

    await Promise.all(backupsToDelete.map((backup) => this.deleteBackup(appUrn, backup.id)));
    this.logger.info(`Cleanup completed for ${appUrn}`);
  }

  /**
   * Delete all backups for an app
   * @param appUrn - The app id
   */
  public async deleteAppBackupsByUrn(appUrn: AppUrn): Promise<void> {
    const backups = await this.listBackupsByAppId(appUrn);

    await Promise.all(backups.map((backup) => this.deleteBackup(appUrn, backup.id)));
  }

  /**
   * List the backups for an app
   * @param appUrn - The app id
   * @returns The list of backups
   */
  public async listBackupsByAppId(appUrn: AppUrn) {
    const { backupDir: backupsDir } = this.getBackupPaths(appUrn);

    if (!(await this.filesystem.isDirectory(backupsDir))) {
      return [];
    }

    try {
      const list = await this.filesystem.listFiles(backupsDir);

      const backups = await Promise.all(
        list.map(async (backup) => {
          if (backup.startsWith('.') || !backup.endsWith('.tar.gz') || sanitizeFilename(backup) !== backup) {
            return null;
          }
          const backupPath = path.join(backupsDir, backup);

          if (!(await this.filesystem.isFile(backupPath))) {
            return null;
          }

          const stats = await this.filesystem.getStats(backupPath);
          return { id: backup, size: stats.size, date: stats.mtime.getTime() };
        }),
      );

      return backups.filter((backup) => backup !== null);
    } catch (error) {
      this.logger.error(`Error listing backups for app ${appUrn}:`, error);
      return [];
    }
  }

  /**
   * Get the file path for a backup
   * @param appUrn - The app id
   * @param filename - The filename of the backup
   * @returns The backup file path
   */
  public async getBackupPath(appUrn: AppUrn, filename: string): Promise<string> {
    const { backupPath } = this.getBackupFilePath(appUrn, filename);

    if (!(await this.filesystem.isFile(backupPath))) {
      throw new Error('The backup file does not exist');
    }

    return backupPath;
  }

  private async validateUploadedArchive(appUrn: AppUrn, source: string, signal?: AbortSignal) {
    try {
      const entries = await this.archiveManager.listTarGz(source, signal);
      this.validateRestoreArchiveEntries(entries);
      const paths = new Map<string, ArchiveEntry>();
      for (const entry of entries) {
        const name = withinArchive(entry.path).replace(/\/$/, '');
        if (paths.has(name)) throw new Error('Duplicate archive entry');
        paths.set(name, entry);
      }
      for (const [name] of paths) {
        let parent = path.posix.dirname(name);
        while (parent !== '.') {
          if (paths.get(parent)?.type === '-') throw new Error('An archive parent is not a directory');
          parent = path.posix.dirname(parent);
        }
      }
      for (const root of ['.', 'app', 'app-data', 'user-config']) {
        if (paths.has(root) && paths.get(root)?.type !== 'd') throw new Error('An archive root is not a directory');
      }
      const hasData = [...paths.keys()].some((name) => name === 'app-data' || name.startsWith('app-data/'));
      if (!hasData || paths.get('app-data')?.type === '-') throw new Error('Missing app data');
      await this.validateArchivedAppConfig(appUrn, source, paths.get('app/config.json'), signal);
      const runtipiEntry = paths.get(runtipiLedgerFile);
      if (runtipiEntry) await this.readRuntipiLedger(source, runtipiEntry, signal);
    } catch (error) {
      signal?.throwIfAborted();
      this.logger.warn('Rejected an invalid uploaded backup', error instanceof Error ? error.name : 'validation error');
      throw new BadRequestException('The uploaded file is not a valid backup for this app');
    }
  }

  private async syncDirectory(directory: string) {
    const handle = await fs.promises.open(directory, fs.constants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await this.stagingCleanup.closeReadOnly(handle);
    }
  }

  public async uploadBackup(appUrn: AppUrn, filename: string, sourceFile: string, signal?: AbortSignal): Promise<void> {
    const { backupDir, backupPath, sanitizedFilename } = this.getBackupFilePath(appUrn, filename);
    const source = this.filesystem.getSafeFilePath(sourceFile);
    const uploadRoot = path.join(backupDir, '.uploads');
    const directory = path.dirname(source);
    if (path.dirname(directory) !== uploadRoot || !path.basename(directory).startsWith('upload-') || path.basename(source) !== 'backup.tar.gz') {
      throw new Error('Invalid backup upload staging path');
    }
    for (const parent of [uploadRoot, directory]) {
      const stats = await fs.promises.lstat(parent);
      if (!stats.isDirectory() || stats.isSymbolicLink() || (stats.mode & 0o777) !== 0o700 || stats.uid !== process.getuid?.()) {
        throw new Error('The backup upload staging directory is not private');
      }
    }
    const file = await fs.promises.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let sibling: string | undefined;
    let linked: { ino: number; dev: number } | undefined;
    let publishedSource = source;
    try {
      const before = await file.stat();
      if (!before.isFile() || (before.mode & 0o777) !== 0o600 || before.uid !== process.getuid?.() || before.nlink !== 1) {
        throw new Error('The uploaded backup is not a private regular file');
      }
      signal?.throwIfAborted();
      await this.validateUploadedArchive(appUrn, source, signal);
      const after = await fs.promises.lstat(source);
      const fields = ['ino', 'dev', 'size', 'mtimeMs', 'ctimeMs', 'mode', 'uid', 'gid'] as const;
      if (fields.some((field) => before[field] !== after[field]) || after.nlink !== 1)
        throw new Error('The uploaded backup changed during validation');
      await file.sync();
      signal?.throwIfAborted();
      try {
        await fs.promises.link(source, backupPath);
        linked = before;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        sibling = await fs.promises.mkdtemp(path.join(backupDir, '.orbis-upload-'));
        publishedSource = path.join(sibling, 'backup.tar.gz');
        await fs.promises.copyFile(source, publishedSource, fs.constants.COPYFILE_EXCL);
        await fs.promises.chmod(publishedSource, 0o600);
        const copy = await fs.promises.open(publishedSource, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const copied = await copy.stat();
          if (copied.size !== before.size) throw new Error('The uploaded backup copy is incomplete');
          await copy.sync();
          signal?.throwIfAborted();
          await fs.promises.link(publishedSource, backupPath);
          linked = copied;
        } finally {
          await this.stagingCleanup.closeReadOnly(copy);
        }
      }
      signal?.throwIfAborted();
      const staged = await fs.promises.lstat(publishedSource);
      const published = await fs.promises.lstat(backupPath);
      const identity = linked;
      if ([staged, published].some(({ ino, dev, nlink }) => ino !== identity.ino || dev !== identity.dev || nlink !== 2))
        throw new Error('The uploaded backup publication changed');
      // Restore accepts only a single-link archive. Detach the receive file
      // before success even if the controller cannot remove its directory.
      await fs.promises.unlink(publishedSource);
      await this.syncDirectory(path.dirname(publishedSource));
      await this.syncDirectory(backupDir);
      signal?.throwIfAborted();
      this.logger.info(`Backup uploaded successfully: ${sanitizedFilename}`);
    } catch (error) {
      if (linked) {
        const target = await fs.promises.lstat(backupPath).catch(() => null);
        if (target?.ino === linked.ino && target.dev === linked.dev) await fs.promises.unlink(backupPath);
      }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ConflictException('A backup with this filename already exists');
      throw error;
    } finally {
      await this.stagingCleanup.closeReadOnly(file);
      if (sibling) await this.stagingCleanup.dispose(appUrn, 'upload', sibling);
    }
  }
}
