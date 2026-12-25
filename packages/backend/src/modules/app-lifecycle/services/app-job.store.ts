import { sha256Hex, canonicalJson } from '@/common/values';
import { writePrivateFile, allowExisting } from '@/common/write-private-file';
import { absent, readPrivateFile, isMissing } from '@/common/read-private-file';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type } from 'arktype';
import type { AppEvent } from '@/modules/queue/entities/app-events';
import { arkAppUrn } from '@runtipi/common/types';

const jobRecordSchema = type({
  version: '1',
  requestId: 'string.uuid',
  appUrn: arkAppUrn,
  command: "'backup' | 'update'",
  appId: 'number.integer > 0',
  appCreatedAt: 'number.integer >= 0',
  appVersion: 'number.integer >= 0',
  'activeContainers?': type({ id: 'string', paused: 'boolean' }).array(),
  'reason?': 'string',
  previousStatus: "'running' | 'stopped'",
  inputSha256: '/^[a-f0-9]{64}$/',
  state: "'queued' | 'running' | 'cancel-requested' | 'sealed' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'",
  createdAt: 'number.integer >= 0',
  startedAt: 'number.integer >= 0 | null',
  cancelRequestedAt: 'number.integer >= 0 | null',
  updatedAt: 'number.integer >= 0',
}).onUndeclaredKey('reject');
export type AppJobRecord = typeof jobRecordSchema.infer;
export const jobStoreError = () => new Error('The app operation record could not be verified. Review the operation before retrying.');
export function jobInputHash(event: AppEvent & { command: 'backup' | 'update' }) {
  const body = canonicalJson({
    form: event.form,
    ...(event.command === 'update'
      ? { performBackup: event.performBackup, ...(event.accessConfirmation && { accessConfirmation: event.accessConfirmation }) }
      : {}),
  });
  if (!body || Buffer.byteLength(body) > 2 * 1024 * 1024) throw jobStoreError();
  return sha256Hex(body);
}
const identity = (value: import('node:fs').Stats) => [value.dev, value.ino, value.mode, value.uid, value.gid].join(':');

export class AppJobStore {
  constructor(private readonly dataDir: string) {}

  private async directory(create: boolean) {
    if (!path.isAbsolute(this.dataDir) || path.resolve(this.dataDir) !== this.dataDir || (await fs.realpath(this.dataDir)) !== this.dataDir)
      throw jobStoreError();
    const directory = path.join(this.dataDir, 'state', 'orbis-app-jobs');
    for (const name of [this.dataDir, path.dirname(directory), directory]) {
      try {
        if (create && name !== this.dataDir) await fs.mkdir(name, { mode: 0o700 }).catch(allowExisting);
        const info = await fs.lstat(name);
        if (
          !info.isDirectory() ||
          info.isSymbolicLink() ||
          (name === directory && (info.mode & 0o077 || (process.geteuid && info.uid !== process.geteuid())))
        )
          throw jobStoreError();
      } catch (error) {
        if (!create && isMissing(error)) return;
        throw error;
      }
    }
    return directory;
  }

  private filename(directory: string, requestId: string) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId)) throw jobStoreError();
    return path.join(directory, `${requestId}.json`);
  }

  private currentFilename(directory: string, appUrn: string) {
    return path.join(directory, `app-${sha256Hex(appUrn)}.json`);
  }

  async read(requestId: string): Promise<AppJobRecord | null> {
    const directory = await this.directory(false);
    const value = directory ? await this.readFile(directory, this.filename(directory, requestId)) : null;
    if (value && value.requestId !== requestId) throw jobStoreError();
    return value;
  }
  async current(appUrn: string): Promise<AppJobRecord | null> {
    const directory = await this.directory(false);
    const value = directory ? await this.readFile(directory, this.currentFilename(directory, appUrn)) : null;
    if (value && value.appUrn !== appUrn) throw jobStoreError();
    return value;
  }
  /** An operation whose record cannot be read any more would hold its app for ever. An update still has its own notes. The file stays for a look at it. */
  async setAside(appUrn: string) {
    const directory = await this.directory(false);
    if (directory) await this.rename(this.currentFilename(directory, appUrn));
  }
  private async rename(file: string) {
    await fs.rename(file, `${file}.unreadable`).catch(absent);
  }

  /** The latest operation of every app. */
  async list(): Promise<AppJobRecord[]> {
    const directory = await this.directory(false);
    if (!directory) return [];
    const names = (await fs.readdir(directory)).filter((name) => /^app-[a-f0-9]{64}\.json$/.test(name));
    const latest = async (name: string) => {
      const current = await this.readFile(directory, path.join(directory, name));
      if (!current) return null;
      const record = await this.read(current.requestId);
      if (!record) throw jobStoreError();
      return record;
    };
    const records = await Promise.all(
      names.map((name) =>
        latest(name).catch(async (error: NodeJS.ErrnoException) => {
          // A disk that does not answer right now says nothing about the record.
          if (error.errno === undefined) await this.rename(path.join(directory, name));
          return null;
        }),
      ),
    );
    return records.filter((record) => record !== null);
  }
  private async readFile(directory: string, filename: string): Promise<AppJobRecord | null> {
    const parent = await fs.lstat(directory);
    const file = await readPrivateFile(filename, { maximum: 64 * 1024, exact: true, fail: jobStoreError }).catch(absent);
    if (!file) return null;
    if (identity(await fs.lstat(directory)) !== identity(parent)) throw jobStoreError();
    return jobRecordSchema.assert(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)));
  }

  async write(value: AppJobRecord, expected?: AppJobRecord, current = false) {
    jobRecordSchema.assert(value);
    const directory = await this.directory(true);
    if (!directory) throw jobStoreError();
    const filename = current ? this.currentFilename(directory, value.appUrn) : this.filename(directory, value.requestId);
    const before = await fs.lstat(directory);
    if (expected && JSON.stringify(current ? await this.current(value.appUrn) : await this.read(value.requestId)) !== JSON.stringify(expected))
      throw jobStoreError();
    await writePrivateFile(filename, JSON.stringify(value), {
      exclusive: !expected,
      check: async () => {
        if (identity(await fs.lstat(directory)) !== identity(before)) throw jobStoreError();
      },
    });
  }
}
