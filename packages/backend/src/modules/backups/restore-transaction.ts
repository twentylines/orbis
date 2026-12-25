import { absent, isMissing } from '@/common/read-private-file';
import { writePrivateFile } from '@/common/write-private-file';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateAppUrn } from '@/common/helpers/app-helpers';
import { spawnAsync } from '@/common/helpers/exec-helpers';
import type { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { type } from 'arktype';
import type { AppUrn } from '@runtipi/common/types';
import { assertNoRestoreMounts } from './restore-mounts';
import { appMigrationLedgerSchema } from '../apps/app-migration-ledger';
import { readBackupNames, validateBackupTree } from './backup-links';
import { syncDirectory } from '@/common/sync-directory';

const groups = ['app-data', 'app', 'user-config'] as const;
type Group = (typeof groups)[number];
type Entry = { name: Group; target: string; parent: string; existed: boolean };
type Journal = {
  version: 1;
  appUrn: AppUrn;
  id: string;
  phase: 'preparing' | 'swapping' | 'committed';
  entries: Entry[];
  migration?: RestoreMigration;
  /** The installed version that belongs to the new files. */
  tipiVersion?: number;
  /** Which request replaces the app. Earlier releases did not record it. */
  request?: string;
  /** The files and the database agree again. Only the directories that nobody uses any more are left. */
  settled?: true;
};
/** Whoever asked for the restore, and how it records for good that the app was replaced. */
export type RestoreRequest = { id: string; replaced: () => Promise<void> };
const restoreMigrationSchema = type({ appId: 'number.integer > 0 & number <= 2147483647', ledger: appMigrationLedgerSchema }).onUndeclaredKey(
  'reject',
);
type RestoreMigration = typeof restoreMigrationSchema.infer;
type Locations = Record<Group, string>;
type Sources = Record<Group, string | null> & Pick<Journal, 'migration' | 'tipiVersion'>;

const workspaceId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const stat = async (file: string) => fs.promises.lstat(file).catch(absent);

const requireDirectory = async (directory: string) => {
  const value = await stat(directory);
  if (!value?.isDirectory()) throw new Error('Restore directory is missing or is not a regular directory');
};

const ensureDirectory = async (directory: string) => {
  if (!(await stat(directory))) await fs.promises.mkdir(directory, { mode: 0o700 });
  await requireDirectory(directory);
};

const visitCopiedTree = async (source: string, destination: string, apply: boolean, signal?: AbortSignal, live = false) => {
  signal?.throwIfAborted();
  const original = await fs.promises.lstat(source, { bigint: true });
  const copied = await fs.promises.lstat(destination, { bigint: true });
  if (!original.isFile() && !original.isDirectory() && !original.isSymbolicLink()) throw new Error('Backup contains unsupported file types');
  if (
    original.isDirectory() !== copied.isDirectory() ||
    original.isFile() !== copied.isFile() ||
    original.isSymbolicLink() !== copied.isSymbolicLink()
  )
    throw new Error('Backup copy is incomplete');
  if (original.isSymbolicLink() && (await fs.promises.readlink(source)) !== (await fs.promises.readlink(destination)))
    throw new Error('Backup copy changed a symbolic link');
  if (original.isSymbolicLink() && !apply) {
    // GNU cp must recreate copied links to preserve their ownership and nanosecond timestamps.
    await fs.promises.unlink(destination);
    return;
  }
  if (original.isDirectory()) {
    for (const name of await readBackupNames(source, live))
      await visitCopiedTree(path.join(source, name), path.join(destination, name), apply, signal, live);
  }
  if (apply) {
    if (original.isSymbolicLink()) {
      await fs.promises.unlink(destination);
      const result = await spawnAsync('cp', ['-pP', '--', source, destination], { signal });
      if (result.stderr.trim()) throw new Error('Backup symbolic link metadata could not be preserved');
      return;
    }
    if (original.uid !== copied.uid || original.gid !== copied.gid) await fs.promises.chown(destination, Number(original.uid), Number(original.gid));
    await fs.promises.chmod(destination, Number(original.mode & 0o7777n));
    const result = await spawnAsync('touch', ['-r', source, '--', destination], { signal });
    if (result.stderr.trim()) throw new Error('Backup timestamps could not be preserved');
  }
};

const verifyCopiedMetadata = async (source: string, destination: string, signal?: AbortSignal, live = false): Promise<void> => {
  signal?.throwIfAborted();
  const original = await fs.promises.lstat(source, { bigint: true });
  const copied = await fs.promises.lstat(destination, { bigint: true });
  if (original.uid !== copied.uid || original.gid !== copied.gid || original.mode !== copied.mode || original.mtimeNs !== copied.mtimeNs)
    throw new Error('Backup copy did not preserve file metadata');
  if (original.isDirectory())
    for (const name of await readBackupNames(source, live))
      await verifyCopiedMetadata(path.join(source, name), path.join(destination, name), signal, live);
};

/** GNU cp also creates sockets and pipes. Removing one changes the time of its directory. */
const removeSpecialFiles = async (source: string, destination: string, signal?: AbortSignal): Promise<void> => {
  signal?.throwIfAborted();
  const kept = await readBackupNames(source, true);
  const special = (await fs.promises.readdir(source)).filter((name) => !kept.includes(name));
  for (const name of special) await fs.promises.rm(path.join(destination, name), { force: true });
  for (const name of kept) {
    const from = path.join(source, name);
    if ((await fs.promises.lstat(from)).isDirectory()) await removeSpecialFiles(from, path.join(destination, name), signal);
  }
  if (!special.length) return;
  const result = await spawnAsync('touch', ['-r', `${source}/.`, '--', destination], { signal });
  if (result.stderr.trim()) throw new Error('Backup timestamps could not be preserved');
};

/** `live`: the source is in use by an app, so it can hold sockets, pipes and files with several names. */
export const preserveTreeMetadata = async (source: string, destination: string, signal?: AbortSignal, live = false) => {
  signal?.throwIfAborted();
  await validateBackupTree(source, signal, live);
  await visitCopiedTree(source, destination, process.platform !== 'linux', signal, live);
  if (process.platform === 'linux') {
    // One metadata pass per tree avoids a process per file and does not recopy data.
    const reference = (await fs.promises.lstat(source)).isDirectory() ? `${source}/.` : source;
    const result = await spawnAsync(
      'cp',
      ['--attributes-only', '--preserve=mode,ownership,timestamps', '--recursive', '--no-dereference', '--', reference, destination],
      { signal },
    );
    if (result.stderr.trim()) throw new Error('Backup file metadata could not be preserved');
    if (live) await removeSpecialFiles(source, destination, signal);
  }
  await verifyCopiedMetadata(source, destination, signal, live);
  signal?.throwIfAborted();
};

const syncTree = async (directory: string) => {
  await requireDirectory(directory);
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await syncTree(file);
    else if (entry.isFile()) {
      const handle = await fs.promises.open(file, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } else if (!entry.isSymbolicLink()) throw new Error('Backup contains unsupported file types');
  }
  await syncDirectory(directory);
};

export class RestoreTransaction {
  private readonly active = new Set<AppUrn>();

  constructor(
    private readonly filesystem: FilesystemService,
    private readonly logger: LoggerService,
    private readonly root: () => string,
    private readonly locations: (appUrn: AppUrn) => Locations,
    private readonly reconcile: (appUrn: AppUrn, restored?: Pick<Journal, 'migration' | 'tipiVersion'>) => Promise<void> = async () => undefined,
    private readonly checkMounts: (directory: string) => Promise<void> = assertNoRestoreMounts,
  ) {}

  private directory(appUrn: AppUrn) {
    validateAppUrn(appUrn);
    return this.filesystem.getSafeFilePath(path.join(this.root(), appUrn));
  }

  private workspace(journal: Journal, entry: Entry) {
    return path.join(path.dirname(entry.target), `.${path.basename(entry.target)}.orbis-restore-${journal.id}`);
  }

  public async pendingApps(): Promise<AppUrn[]> {
    if (!(await stat(this.root()))) return [];
    await requireDirectory(path.dirname(this.root()));
    await requireDirectory(this.root());
    const pending: AppUrn[] = [];
    for (const entry of await fs.promises.readdir(this.root(), { withFileTypes: true })) {
      if (!entry.isDirectory()) throw new Error('Restore recovery journal is not a regular directory');
      pending.push(validateAppUrn(entry.name));
    }
    return pending;
  }

  private async hasJournal(appUrn: AppUrn) {
    if (await stat(path.dirname(this.root()))) await requireDirectory(path.dirname(this.root()));
    if (await stat(this.root())) await requireDirectory(this.root());
    const directory = this.directory(appUrn);
    if (!(await stat(directory))) return false;
    await requireDirectory(directory);
    return true;
  }

  /** Whether the app itself waits for a recovery. Leftovers of a finished restore never hold it. */
  public async isPending(appUrn: AppUrn) {
    if (!(await this.hasJournal(appUrn))) return false;
    try {
      return JSON.parse(await fs.promises.readFile(path.join(this.directory(appUrn), 'journal.json'), 'utf8')).settled !== true;
    } catch (error) {
      // Without a journal nothing was moved, or all of it is done.
      return !isMissing(error);
    }
  }

  private async write(journal: Journal) {
    const directory = this.directory(journal.appUrn);
    await writePrivateFile(path.join(directory, 'journal.json'), `${JSON.stringify(journal)}\n`);
  }

  private async read(appUrn: AppUrn): Promise<Journal | null> {
    const file = path.join(this.directory(appUrn), 'journal.json');
    const value = await stat(file);
    if (!value) return null;
    if (!value.isFile() || value.nlink !== 1 || value.size > 65536) throw new Error('Invalid restore recovery journal');
    const record = JSON.parse(await fs.promises.readFile(file, 'utf8')) as Journal;
    const locations = this.locations(appUrn);
    if (
      record?.version !== 1 ||
      record.appUrn !== appUrn ||
      typeof record.id !== 'string' ||
      !workspaceId.test(record.id) ||
      !['preparing', 'swapping', 'committed'].includes(record.phase) ||
      !Array.isArray(record.entries) ||
      record.entries.length !== groups.length ||
      (record.migration !== undefined && restoreMigrationSchema(record.migration) instanceof type.errors)
    )
      throw new Error('Invalid restore recovery journal');
    for (const [index, name] of groups.entries()) {
      const entry = record.entries[index];
      if (entry?.name !== name || entry.target !== locations[name] || typeof entry.existed !== 'boolean' || typeof entry.parent !== 'string')
        throw new Error('Restore locations changed; the recovery journal has been preserved');
      if (record.settled) continue;
      await this.checkParent(entry);
      const workspace = this.workspace(record, entry);
      if (await stat(workspace)) {
        await requireDirectory(workspace);
        await this.checkMounts(workspace);
      }
      if (await stat(entry.target)) await this.checkMounts(entry.target);
    }
    return record;
  }

  private async checkParent(entry: Entry) {
    await requireDirectory(path.dirname(entry.target));
    if ((await fs.promises.realpath(path.dirname(entry.target))) !== entry.parent)
      throw new Error('Restore locations changed; the recovery journal has been preserved');
  }

  private async rename(source: string, destination: string) {
    await fs.promises.rename(source, destination);
    await syncDirectory(path.dirname(source));
    if (path.dirname(source) !== path.dirname(destination)) await syncDirectory(path.dirname(destination));
  }

  private async cleanup(journal: Journal) {
    for (const entry of journal.entries) {
      if (!(await stat(path.dirname(entry.target)))) continue;
      await this.checkParent(entry);
      const workspace = this.workspace(journal, entry);
      if (await stat(workspace)) await this.checkMounts(workspace);
      await fs.promises.rm(workspace, { recursive: true, force: true });
      await syncDirectory(path.dirname(entry.target));
    }
    await fs.promises.rm(this.directory(journal.appUrn), { recursive: true });
    await syncDirectory(this.root());
  }

  private async settle(journal: Journal) {
    await this.reconcile(journal.appUrn, journal.phase === 'committed' ? journal : undefined);
    journal.settled = true;
    await this.write(journal);
  }

  /** The app no longer depends on this. What fails here is repeated at the next start or change of the app. */
  private async finish(journal: Journal, restore?: RestoreRequest) {
    const replaced = journal.phase === 'committed' && (journal.request === undefined || journal.request === restore?.id);
    try {
      // Until this is recorded, only the journal can tell that the restore has finished.
      if (replaced) await restore?.replaced();
      await this.cleanup(journal);
    } catch (error) {
      this.logger.warn('The restore is complete. What it left behind is removed before the next change of the app.', error);
    }
    return replaced;
  }

  private async recoverUnlocked(appUrn: AppUrn, restore?: RestoreRequest) {
    if (!(await this.hasJournal(appUrn))) return false;
    const journal = await this.read(appUrn);
    if (!journal) {
      // No live rename can precede the first durable journal, or follow its final removal.
      await fs.promises.rm(this.directory(appUrn), { recursive: true });
      await syncDirectory(this.root());
      return false;
    }
    if (journal.settled) return this.finish(journal, restore);
    if (journal.phase === 'swapping') {
      for (const entry of [...journal.entries].reverse()) {
        await this.checkParent(entry);
        const workspace = this.workspace(journal, entry);
        const previous = path.join(workspace, 'previous');
        const incoming = path.join(workspace, 'incoming');
        const discarded = path.join(workspace, 'discarded');
        const original = await stat(previous);
        const target = await stat(entry.target);
        if (original) {
          await requireDirectory(previous);
          if (target) {
            await requireDirectory(entry.target);
            await this.rename(entry.target, discarded);
          }
          await this.rename(previous, entry.target);
        } else if (entry.existed) {
          await requireDirectory(entry.target);
        } else if (target && !(await stat(incoming))) {
          await requireDirectory(entry.target);
          await this.rename(entry.target, discarded);
        }
      }
    } else if (journal.phase === 'committed') {
      for (const entry of journal.entries) await requireDirectory(entry.target);
    }
    await this.settle(journal);
    return this.finish(journal, restore);
  }

  /** Says whether this very restore had already replaced the app before it was interrupted. */
  public async recover(appUrn: AppUrn, restore?: RestoreRequest) {
    if (this.active.has(appUrn)) throw new Error('An app restore is already in progress');
    this.active.add(appUrn);
    try {
      return await this.recoverUnlocked(appUrn, restore);
    } finally {
      this.active.delete(appUrn);
    }
  }

  /** Only for an app that is completely removed: until then `previous` can be the only copy of its data. The journal can be what is unreadable, so it is not asked. */
  public async discard(appUrn: AppUrn) {
    if (this.active.has(appUrn)) throw new Error('An app restore is already in progress');
    this.active.add(appUrn);
    try {
      const directory = this.directory(appUrn);
      if (!(await stat(directory))?.isDirectory()) return;
      for (const target of Object.values(this.locations(appUrn))) {
        const parent = path.dirname(target);
        const prefix = `.${path.basename(target)}.orbis-restore-`;
        for (const entry of await fs.promises
          .readdir(parent, { withFileTypes: true })
          .catch(absent)
          .then((found) => found ?? [])) {
          if (!entry.isDirectory() || !entry.name.startsWith(prefix) || !workspaceId.test(entry.name.slice(prefix.length))) continue;
          const workspace = path.join(parent, entry.name);
          try {
            await this.checkMounts(workspace);
            await fs.promises.rm(workspace, { recursive: true });
            await syncDirectory(parent);
          } catch (error) {
            this.logger.warn(`${appUrn} was removed, but ${workspace} could not be. Remove it yourself once nothing uses it.`, error);
          }
        }
      }
      await fs.promises.rm(directory, { recursive: true });
      await syncDirectory(this.root());
    } finally {
      this.active.delete(appUrn);
    }
  }

  /** Fills a new directory through `prepare`, which says what of it belongs to the app, and swaps that in as a whole. */
  public async replace(appUrn: AppUrn, prepare: (directory: string) => Promise<Sources>, restore?: RestoreRequest) {
    if (this.active.has(appUrn)) throw new Error('An app restore is already in progress');
    this.active.add(appUrn);
    try {
      await this.recoverUnlocked(appUrn);
      if (await this.hasJournal(appUrn))
        throw new Error(`Files of an earlier restore could not be removed. Free ${this.directory(appUrn)} and try again. Nothing was changed.`);
      const root = this.filesystem.getSafeFilePath(this.root());
      await ensureDirectory(path.dirname(root));
      await ensureDirectory(root);
      await syncDirectory(path.dirname(root));
      const locations = this.locations(appUrn);
      const entries: Entry[] = [];
      for (const name of groups) {
        const target = this.filesystem.getSafeFilePath(locations[name]);
        await fs.promises.mkdir(path.dirname(path.dirname(target)), { recursive: true });
        await ensureDirectory(path.dirname(target));
        const current = await stat(target);
        if (current && !current.isDirectory()) throw new Error('Live restore destination is not a regular directory');
        if (current) await this.checkMounts(target);
        entries.push({ name, target, parent: await fs.promises.realpath(path.dirname(target)), existed: Boolean(current) });
      }
      const journal: Journal = { version: 1, appUrn, id: randomUUID(), phase: 'preparing', entries, request: restore?.id };
      await fs.promises.mkdir(this.directory(appUrn), { mode: 0o700 });
      await syncDirectory(root);
      try {
        await this.write(journal);
        for (const entry of entries) {
          const workspace = this.workspace(journal, entry);
          await fs.promises.mkdir(workspace, { mode: 0o700 });
          await syncDirectory(path.dirname(workspace));
        }
        const dataEntry = entries[0];
        if (!dataEntry) throw new Error('Missing app data restore location');
        const extraction = path.join(this.workspace(journal, dataEntry), 'extracted');
        await fs.promises.mkdir(extraction, { mode: 0o700 });
        const sources = await prepare(extraction);
        for (const entry of entries) {
          const workspace = this.workspace(journal, entry);
          const incoming = path.join(workspace, 'incoming');
          const source = sources[entry.name];
          if (source) {
            const relative = path.relative(extraction, source);
            if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid restore staging location');
            await requireDirectory(source);
            try {
              await fs.promises.rename(source, incoming);
              await syncDirectory(path.dirname(source));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
              if (!(await this.filesystem.copyDirectory(source, incoming, { preserveTimestamps: true, verbatimSymlinks: true, dereference: false })))
                throw new Error('App files could not be staged for restore');
              await preserveTreeMetadata(source, incoming);
            }
          } else await fs.promises.mkdir(incoming);
          await validateBackupTree(incoming);
          await syncTree(incoming);
          await syncDirectory(workspace);
          await syncDirectory(path.dirname(workspace));
        }
        journal.tipiVersion = sources.tipiVersion;
        if (sources.migration) journal.migration = restoreMigrationSchema.assert(sources.migration);
        journal.phase = 'swapping';
        await this.write(journal);
        for (const entry of entries) {
          await this.checkParent(entry);
          if (await stat(entry.target)) await this.checkMounts(entry.target);
          const workspace = this.workspace(journal, entry);
          if (entry.existed) await this.rename(entry.target, path.join(workspace, 'previous'));
          else if (await stat(entry.target)) throw new Error('Restore destination changed while staging');
          await this.rename(path.join(workspace, 'incoming'), entry.target);
        }
        journal.phase = 'committed';
        await this.write(journal);
      } catch (error) {
        try {
          // The new files may already have won although that could not be confirmed.
          if (await this.recoverUnlocked(appUrn, restore)) return;
        } catch (recoveryError) {
          throw new AggregateError(
            [error, recoveryError],
            'Restore recovery is incomplete. Original directories and the recovery journal were preserved.',
          );
        }
        throw error;
      }
      await this.settle(journal).catch(async (error) => {
        if (await this.isPending(appUrn)) throw error;
      });
      await this.finish(journal, restore);
    } finally {
      this.active.delete(appUrn);
    }
  }
}
