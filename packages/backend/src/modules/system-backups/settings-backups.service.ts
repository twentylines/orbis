import { UUID_V4 } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { readPrivateFile, isMissing } from '@/common/read-private-file';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import type { ReadStream } from 'node:fs';
import { settingsBackupJobSchema, settingsBackupSelectionSchema, type SettingsBackupJob } from '@runtipi/common/schemas/settings-backup';
import { ConfigurationService } from '@/core/config/configuration.service';
import { enterBackupMutation } from '@/common/backup-maintenance';
import { AuthService } from '../auth/auth.service';
import { privateBackupDirectory } from './backup-files';
import { SettingsBackupSourceService } from './settings-backup-source.service';
import { authorizeSettingsExport } from './settings-export-authorization';

type Credentials = { password: string; totpCode?: string };
type Stored = SettingsBackupJob & { ownerId: number };
const storedSchema = settingsBackupJobSchema.merge({ ownerId: 'number.integer > 0' }).onDeepUndeclaredKey('reject');
const fail = () => new ConflictException('The backup is not ready. Your saved backups and apps were kept.');
const matches = (a: Awaited<ReturnType<typeof fs.stat>>, b: Awaited<ReturnType<typeof fs.stat>>) =>
  (['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeMs', 'ctimeMs'] as const).every((key) => a[key] === b[key]);

@Injectable()
export class SettingsBackupsService {
  private readonly logger = new Logger(SettingsBackupsService.name);
  private readonly jobs = new Map<string, Stored>();
  private readonly downloads = new Map<string, Set<ReadStream>>();
  private readonly admissions = new Map<string, number>();
  private loaded?: Promise<void>;
  private active?: { id: string; abort: AbortController; done: Promise<void> };
  private reserved: string | null = null;
  private closing = false;
  constructor(
    private readonly config: ConfigurationService,
    private readonly auth: AuthService,
    private readonly source: SettingsBackupSourceService,
  ) {}

  private root() {
    return path.join(this.config.get('directories').dataDir, 'backups', 'settings-bundles');
  }
  private directory(id: string) {
    if (!UUID_V4.test(id)) throw new NotFoundException('Backup not found.');
    return path.join(this.root(), id);
  }
  private public(job: Stored): SettingsBackupJob {
    const { ownerId: _owner, ...value } = structuredClone(job);
    return settingsBackupJobSchema.assert(value);
  }
  private async initialize() {
    this.loaded ??= this.load();
    await this.loaded;
  }
  private async load() {
    await privateBackupDirectory(this.root());
    for (const id of await fs.readdir(this.root())) {
      const job = await this.readStored(id).catch(() => undefined);
      if (!job) {
        this.logger.warn(`The settings backup ${id} could not be read.`);
        continue;
      }
      if (job.status === 'running' || job.status === 'queued') {
        job.status = 'interrupted';
        await this.save(job);
      }
      this.jobs.set(id, job);
    }
  }
  private async readStored(id: string): Promise<Stored | undefined> {
    const directory = this.directory(id);
    try {
      await fs.lstat(directory);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    await privateBackupDirectory(directory);
    const filename = path.join(directory, 'job.json');
    const { bytes } = await readPrivateFile(filename, { maximum: 65_536, exact: true, fail });
    const job = storedSchema.assert(JSON.parse(bytes.toString())) as Stored;
    if (job.id !== id || !Number.isSafeInteger(job.ownerId)) throw fail();
    return job;
  }
  private async save(job: Stored) {
    const value = storedSchema.assert(structuredClone(job));
    const directory = this.directory(value.id);
    await privateBackupDirectory(directory);
    const before = await fs.lstat(directory);
    await writePrivateFile(path.join(directory, 'job.json'), JSON.stringify(value), {
      check: async () => {
        await privateBackupDirectory(directory);
        const current = await fs.lstat(directory);
        if (current.dev !== before.dev || current.ino !== before.ino) throw fail();
      },
    });
  }
  private async verify(request: Request, ownerId: number, credentials: Credentials) {
    const before = await this.auth.operatorActionContext(request);
    if (before.userId !== ownerId) throw fail();
    await this.auth.verifySensitiveAction(ownerId, credentials.password, credentials.totpCode);
    const after = await this.auth.operatorActionContext(request);
    if (before.userId !== after.userId || before.securityBinding !== after.securityBinding || before.sessionBinding !== after.sessionBinding)
      throw fail();
  }
  private async find(id: string) {
    this.directory(id);
    await this.initialize();
    const job = this.jobs.get(id);
    if (!job) throw new NotFoundException('Backup not found.');
    return job;
  }
  async list() {
    await this.initialize();
    return { version: 1 as const, jobs: [...this.jobs.values()].map((job) => this.public(job)) };
  }

  async create(ownerId: number, request: Request, credentials: Credentials, selection: unknown, passphrase?: string) {
    const contents = settingsBackupSelectionSchema.assert(structuredClone(selection));
    if (contents.timeMachine.length) throw new ConflictException('Time Machine captures are now part of full backups.');
    const exportId = randomUUID();
    const recheck = await authorizeSettingsExport(this.auth, request, credentials, ownerId);
    const encryptionKey = passphrase === undefined ? credentials.password : passphrase;
    if (typeof encryptionKey !== 'string' || encryptionKey.length < 8 || !encryptionKey.trim() || encryptionKey.length > 1024)
      throw new ConflictException('Choose a separate backup passphrase of at least 8 characters.');
    await this.initialize();
    const release = enterBackupMutation();
    if (!release || this.closing || this.active || this.reserved || this.jobs.size >= 32) {
      release?.();
      throw fail();
    }
    const job: Stored = {
      version: 1,
      id: exportId,
      ownerId,
      createdAt: Date.now(),
      status: 'queued',
      stage: 'preparing',
      completedBytes: 0,
      totalBytes: null,
      bytes: 0,
      sha256: null,
      selection: contents,
    };
    this.reserved = job.id;
    try {
      await fs.mkdir(this.directory(job.id), { mode: 0o700 });
      await this.save(job);
      this.jobs.set(job.id, job);
    } catch (error) {
      this.reserved = null;
      throw error;
    } finally {
      release();
    }
    return {
      job: this.public(job),
      start: () => this.run(job, recheck, encryptionKey),
    };
  }
  private run(job: Stored, recheck: () => Promise<void>, passphrase: string) {
    if (this.closing || this.active || this.reserved !== job.id || this.jobs.get(job.id) !== job) return;
    this.reserved = null;
    const abort = new AbortController();
    const active = { id: job.id, abort, done: Promise.resolve() };
    this.active = active;
    active.done = (async () => {
      let writes = Promise.resolve();
      try {
        job.status = 'running';
        await this.save(job);
        let lastSave = 0;
        const result = await this.source.write({
          ownerId: job.ownerId,
          selection: job.selection,
          passphrase,
          directory: this.directory(job.id),
          destination: path.join(this.directory(job.id), 'archive.orbis-settings'),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(60 * 60_000)]),
          progress: (value) => {
            const changedStage = job.stage !== value.stage;
            Object.assign(job, value);
            if (changedStage || Date.now() - lastSave >= 500) {
              lastSave = Date.now();
              const snapshot = structuredClone(job);
              writes = writes.then(() => this.save(snapshot));
              void writes.catch(() => abort.abort());
            }
          },
          leftOut: (notes) => {
            job.notes = [...(job.notes ?? []), ...notes];
          },
          recheck,
        });
        await writes;
        const ready: Stored = {
          ...job,
          status: 'ready',
          stage: 'complete',
          completedBytes: result.bytes,
          totalBytes: result.bytes,
          bytes: result.bytes,
          sha256: result.sha256,
        };
        await this.save(ready);
        this.jobs.set(job.id, ready);
      } catch {
        await writes.catch(() => undefined);
        const failed: Stored = { ...job, status: abort.signal.aborted ? 'cancelled' : 'failed' };
        await this.save(failed).catch(() => undefined);
        this.jobs.set(job.id, failed);
      } finally {
        if (this.active === active) this.active = undefined;
      }
    })();
  }

  private async sessionContext(request: Request, ownerId: number) {
    const context = await this.auth.operatorActionContext(request);
    if (context.userId !== ownerId) throw fail();
    return context;
  }
  private async verifySession(request: Request, ownerId: number, before: Awaited<ReturnType<AuthService['operatorActionContext']>>) {
    const after = await this.sessionContext(request, ownerId);
    if (before.securityBinding !== after.securityBinding || before.sessionBinding !== after.sessionBinding) throw fail();
  }
  private async ready(id: string) {
    const job = await this.find(id);
    if (job.status !== 'ready' || !job.sha256 || this.closing) throw fail();
    return job;
  }
  async downloadInfo(id: string, ownerId: number, request: Request) {
    const before = await this.sessionContext(request, ownerId);
    const job = await this.ready(id);
    await this.verifySession(request, ownerId, before);
    if ((await this.ready(id)) !== job) throw fail();
    return {
      version: 1 as const,
      href: `/api/system-backups/settings-bundles/${id}/download`,
      filename: `orbis-settings-${id}.orbis-settings`,
      bytes: job.bytes,
      sha256: job.sha256,
    };
  }
  async downloadSession(id: string, ownerId: number, request: Request) {
    const before = await this.sessionContext(request, ownerId);
    const job = await this.ready(id);
    return this.openDownload(id, job, async () => {
      await this.verifySession(request, ownerId, before);
      if ((await this.ready(id)) !== job) throw fail();
    });
  }
  async download(id: string, ownerId: number, request: Request, credentials: Credentials) {
    const job = await this.find(id);
    await this.verify(request, ownerId, credentials);
    if (job.status !== 'ready' || !job.sha256 || this.closing) throw fail();
    return this.openDownload(id, job);
  }
  private async openDownload(id: string, job: Stored, validate?: () => Promise<void>) {
    const filename = path.join(this.directory(id), 'archive.orbis-settings');
    this.admissions.set(id, (this.admissions.get(id) ?? 0) + 1);
    let file: Awaited<ReturnType<typeof fs.open>> | undefined;
    let transferred = false;
    try {
      file = await fs.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const before = await file.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size !== job.bytes || before.mode & 0o077 || before.uid !== process.getuid?.())
        throw fail();
      const hash = createHash('sha256');
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      if (hash.digest('hex') !== job.sha256 || !matches(before, await file.stat()) || !matches(before, await fs.lstat(filename))) throw fail();
      await validate?.();
      if (!matches(before, await file.stat()) || !matches(before, await fs.lstat(filename))) throw fail();
      const stream = file.createReadStream({ start: 0, autoClose: true });
      const readers = this.downloads.get(id) ?? new Set<ReadStream>();
      readers.add(stream);
      this.downloads.set(id, readers);
      stream.once('close', () => {
        readers.delete(stream);
        if (!readers.size) this.downloads.delete(id);
      });
      transferred = true;
      return { stream, bytes: job.bytes };
    } finally {
      if (!transferred) await file?.close();
      const remaining = (this.admissions.get(id) ?? 1) - 1;
      if (remaining) this.admissions.set(id, remaining);
      else this.admissions.delete(id);
    }
  }
  async remove(id: string, ownerId: number, request: Request, credentials: Credentials) {
    await this.find(id);
    await this.verify(request, ownerId, credentials);
    if (this.downloads.get(id)?.size || this.admissions.has(id))
      throw new ConflictException('Wait for this backup download to finish before removing it.');
    if (this.reserved === id) this.reserved = null;
    if (this.active?.id === id) {
      this.active.abort.abort();
      await this.active.done;
    }
    await privateBackupDirectory(this.directory(id));
    await fs.rm(this.directory(id), { recursive: true });
    this.jobs.delete(id);
    return { removed: true };
  }
  async onModuleDestroy() {
    this.closing = true;
    this.reserved = null;
    this.active?.abort.abort();
    await this.active?.done;
    for (const readers of this.downloads.values()) for (const stream of readers) stream.destroy();
  }
}
