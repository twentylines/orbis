import { sha256Hex, SHA256, UUID_V4 } from '@/common/values';
import { createPrivateFile, writePrivateFile, allowExisting } from '@/common/write-private-file';
import { absent, exists, readPrivateFile, requirePrivateDirectory, isMissing } from '@/common/read-private-file';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type } from 'arktype';
import { backupMetadataBytes } from './backup-crypto';
import { privateBackupDirectory } from './backup-files';
import { syncExactDirectory } from '@/common/sync-directory';

const maximumFile = 32 * 1024 ** 2;
const id = type(UUID_V4);
const hash = type(SHA256);
const savedFile = type({ bytes: `0 <= number.integer <= ${maximumFile}`, sha256: hash, mode: '0 <= number.integer <= 511' })
  .onUndeclaredKey('reject')
  .or('null');
const capture = type({
  pointId: id,
  createdAt: '0 < number.integer <= 9007199254740991',
  archiveSha256: hash,
  metadataSha256: hash,
  existed: 'boolean',
}).onUndeclaredKey('reject');
const stateSchema = type({
  version: '1',
  id,
  ownerId: '0 < number.integer <= 9007199254740991',
  importId: id,
  reviewId: id,
  archiveSha256: hash,
  createdAt: '0 < number.integer <= 9007199254740991',
  phase: "'preparing' | 'prepared' | 'applying' | 'complete' | 'rolling-back' | 'rolled-back' | 'recovery'",
  files: type({ relative: 'string', before: savedFile, after: savedFile }).onUndeclaredKey('reject').array().atMostLength(128),
  captures: capture.array().atMostLength(16),
  /** The looks somebody had chosen when the restore began. */
  'looks?': type('string').array().atMostLength(2),
  /** What was left out, in words for the person who asked for the restore. */
  'notes?': type('string <= 400').array().atMostLength(30),
  'runtimeBefore?': type({ bytes: '1 <= number.integer <= 1048576', sha256: hash }).onUndeclaredKey('reject'),
}).onDeepUndeclaredKey('reject');
export type SettingsTransactionState = typeof stateSchema.infer;
const fail = () => new Error('The settings restore needs recovery. Saved backups and Docker apps were kept.');
const terminal = (phase: SettingsTransactionState['phase']) => phase === 'complete' || phase === 'rolled-back';

const isLook = (relative: string) => relative === 'themes/sign-in.json' || /^themes\/accounts\/[1-9]\d*\.json$/.test(relative);

function targetAllowed(relative: string, ownerId: number) {
  return (
    relative === 'settings.json' ||
    relative === `desktop/${ownerId}.json` ||
    relative === `desktop-extras/${ownerId}.json` ||
    relative === `theme-settings/${ownerId}.json` ||
    relative === `wallpapers/${ownerId}.image` ||
    relative === `wallpapers/${ownerId}.image.saved` ||
    relative === `theme-packs/${ownerId}/registry.json` ||
    relative === 'themes/installed.json' ||
    relative === 'themes/withdrawals.json' ||
    relative === 'themes/sign-in.json' ||
    relative === 'themes/publisher.json' ||
    relative === `themes/accounts/${ownerId}.json` ||
    /^themes\/packs\/[a-f0-9]{64}\.orbis$/.test(relative) ||
    new RegExp(`^themes/sounds/${ownerId}/(?:list\\.json|[a-f0-9]{64})$`).test(relative) ||
    relative === `widgets/places/${ownerId}.json` ||
    /^widgets\/own\/[a-z0-9]+(?:-[a-z0-9]+)*\.json$/.test(relative) ||
    new RegExp(`^theme-packs/${ownerId}/[a-z][a-z0-9-]{2,47}/(?:0|[1-9]\\d{0,3})\\.(?:0|[1-9]\\d{0,3})\\.(?:0|[1-9]\\d{0,3})/[a-f0-9]{64}$`).test(
      relative,
    )
  );
}
function validate(value: unknown) {
  const state = stateSchema.assert(value);
  if (
    (!state.files.length && !state.captures.length && !['preparing', 'rolling-back', 'rolled-back', 'recovery'].includes(state.phase)) ||
    new Set(state.files.map((file) => file.relative)).size !== state.files.length ||
    new Set(state.captures.map((point) => point.pointId)).size !== state.captures.length ||
    state.files.some((file) => !targetAllowed(file.relative, state.ownerId) || [file.before, file.after].some((item) => item && item.mode & 0o022))
  )
    throw fail();
  return state;
}
const readPrivate = async (filename: string, maximum: number) => (await readPrivateFile(filename, { maximum, exact: true, fail })).bytes;
async function atomic(filename: string, data: Buffer, exclusive = false) {
  const directory = path.dirname(filename);
  await privateBackupDirectory(directory);
  const before = await fs.lstat(directory);
  await writePrivateFile(filename, data, {
    exclusive,
    check: async () => {
      await privateBackupDirectory(directory);
      const current = await fs.lstat(directory);
      if (current.dev !== before.dev || current.ino !== before.ino) throw fail();
    },
  });
}
async function recoveryKey(store: string, create: boolean) {
  const filename = path.join(store, 'recovery.key');
  try {
    return await readPrivate(filename, 32);
  } catch (error) {
    if (!create || !isMissing(error)) throw error;
    const key = randomBytes(32);
    try {
      await atomic(filename, key, true).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      });
    } finally {
      key.fill(0);
    }
    return readPrivate(filename, 32);
  }
}

const storeOf = (dataDir: string) => path.join(dataDir, 'backups', 'settings-restores');

/** Caller retains the process-shared restore lease and exclusive maintenance throughout preparation, mutation and recovery. */
export class SettingsBackupTransaction {
  private constructor(
    private readonly dataDir: string,
    readonly directory: string,
    private current: SettingsTransactionState,
  ) {}
  get state(): Readonly<SettingsTransactionState> {
    return structuredClone(this.current);
  }
  static async active(dataDir: string) {
    const store = storeOf(dataDir);
    let pointer: unknown;
    try {
      await requirePrivateDirectory(store, fail);
      pointer = JSON.parse((await readPrivate(path.join(store, 'active.json'), 1024)).toString('utf8'));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    const parsed = type({ version: '1', id }).onUndeclaredKey('reject').assert(pointer);
    const directory = path.join(store, parsed.id);
    await privateBackupDirectory(directory);
    const state = validate(JSON.parse((await readPrivate(path.join(directory, 'journal.json'), 256 * 1024)).toString('utf8')));
    if (state.id !== parsed.id) throw fail();
    return new SettingsBackupTransaction(dataDir, directory, state);
  }
  static async reserve(options: { dataDir: string; ownerId: number; importId: string; reviewId: string; archiveSha256: string }) {
    const { dataDir, ...selection } = options;
    const previous = await SettingsBackupTransaction.active(dataDir);
    if (previous && !terminal(previous.state.phase)) throw fail();
    const looks: string[] = [];
    for (const name of ['themes/sign-in.json', `themes/accounts/${options.ownerId}.json`])
      if (await exists(path.join(dataDir, 'state', name))) looks.push(name);
    const state = validate({ version: 1, id: randomUUID(), ...selection, createdAt: Date.now(), phase: 'preparing', files: [], captures: [], looks });
    const store = storeOf(dataDir);
    await privateBackupDirectory(store);
    const directory = path.join(store, state.id);
    await fs.mkdir(directory, { mode: 0o700 });
    const transaction = new SettingsBackupTransaction(dataDir, directory, state);
    await transaction.save(state);
    await atomic(path.join(store, 'active.json'), Buffer.from(JSON.stringify({ version: 1, id: state.id })));
    return transaction;
  }
  /** Captures what each file holds now and is going to hold. Nothing outside the transaction changes. */
  async prepare(files: { relative: string; data: Buffer | null }[], signal: AbortSignal, runtimeBefore?: Buffer, notes: string[] = []) {
    if (this.current.phase !== 'preparing') throw fail();
    const describe = (data: Buffer) => ({ bytes: data.length, sha256: sha256Hex(data) });
    const state = validate({
      ...this.current,
      createdAt: Date.now(),
      phase: 'prepared',
      files: files.map(({ relative, data }) => ({ relative, before: null, after: data && { ...describe(data), mode: 0o600 } })),
      ...(runtimeBefore ? { runtimeBefore: describe(runtimeBefore) } : {}),
      ...(notes.length ? { notes } : {}),
    });
    signal.throwIfAborted();
    await privateBackupDirectory(this.directory);
    const key = await recoveryKey(path.dirname(this.directory), true);
    const capture = async (name: string, data: Buffer, maximum?: number) =>
      atomic(path.join(this.directory, `${name}.orbis`), await backupMetadataBytes(data, key.toString('base64url'), false, maximum), true);
    try {
      if (key.length !== 32) throw fail();
      if (runtimeBefore) await capture('runtime-before', runtimeBefore);
      for (const [index, record] of state.files.entries()) {
        signal.throwIfAborted();
        const before = await this.readTarget(record.relative);
        try {
          if (before) {
            record.before = { ...describe(before.data), mode: before.mode };
            await capture(`before-${index}`, before.data, maximumFile);
          } else if (this.current.looks?.includes(record.relative)) {
            // Sentinel reset this look since the restore began, and that is newer.
            record.after = null;
            continue;
          }
          const after = files[index]?.data;
          if (after) await capture(`after-${index}`, after, maximumFile);
        } finally {
          before?.data.fill(0);
        }
      }
      await this.save(state);
    } finally {
      key.fill(0);
    }
  }
  private async save(change: Partial<SettingsTransactionState>) {
    const next = validate({ ...this.current, ...change });
    await atomic(path.join(this.directory, 'journal.json'), Buffer.from(JSON.stringify(next)));
    this.current = next;
  }
  private async parent(relative: string, create = false) {
    if (!targetAllowed(relative, this.current.ownerId)) throw fail();
    const base = path.resolve(this.dataDir);
    let directory = base;
    const seals: { directory: string; stat: Awaited<ReturnType<typeof fs.stat>> }[] = [];
    for (const part of ['', 'state', ...relative.split('/').slice(0, -1)]) {
      if (part) directory = path.join(directory, part);
      if (create && directory !== base) {
        await fs.mkdir(directory, { mode: 0o700 }).catch(allowExisting);
      }
      const stat = await fs.lstat(directory);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        stat.uid !== process.getuid?.() ||
        stat.mode & 0o022 ||
        (await fs.realpath(directory)) !== directory
      )
        throw fail();
      seals.push({ directory, stat });
    }
    return {
      directory,
      assert: async () => {
        for (const seal of seals) {
          const current = await fs.lstat(seal.directory);
          if (
            current.dev !== seal.stat.dev ||
            current.ino !== seal.stat.ino ||
            current.mode !== seal.stat.mode ||
            current.uid !== seal.stat.uid ||
            current.isSymbolicLink()
          )
            throw fail();
        }
      },
    };
  }
  private async readTarget(relative: string): Promise<{ data: Buffer; mode: number } | null> {
    let parent: Awaited<ReturnType<SettingsBackupTransaction['parent']>>;
    try {
      parent = await this.parent(relative);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    const filename = path.join(parent.directory, path.basename(relative));
    const file = await readPrivateFile(filename, { maximum: maximumFile, forbidden: 0o022, exact: true, fail }).catch(absent);
    await parent.assert();
    return file && { data: file.bytes, mode: Number(file.info.mode & 0o777n) };
  }
  private async holds(relative: string, expected: SettingsTransactionState['files'][number]['before']) {
    const current = await this.readTarget(relative);
    if (!current || !expected) return current === expected;
    try {
      return expected.bytes === current.data.length && expected.mode === current.mode && expected.sha256 === sha256Hex(current.data);
    } finally {
      current.data.fill(0);
    }
  }
  /**
   * Sentinel can reset a look at any time, and somebody can choose another one while a restore waits to be taken back.
   * Both are newer than what this restore knows.
   */
  private async lookIsNewer({ relative, before, after }: SettingsTransactionState['files'][number]) {
    if (!isLook(relative) || (await this.holds(relative, after))) return false;
    return !(await this.holds(relative, before));
  }
  private async restoreFile(index: number, direction: 'before' | 'after', signal: AbortSignal) {
    signal.throwIfAborted();
    const entry = this.current.files[index];
    if (!entry) throw fail();
    await this.clearTemporary(index);
    const other = entry[direction === 'after' ? 'before' : 'after'];
    if (await this.holds(entry.relative, entry[direction])) return;
    if (await this.lookIsNewer(entry)) return;
    const assertUnchanged = async () => {
      if (!(await this.holds(entry.relative, other))) throw fail();
    };
    await assertUnchanged();
    const desired = entry[direction];
    const parent = await this.parent(entry.relative, desired !== null);
    const filename = path.join(parent.directory, path.basename(entry.relative));
    if (desired === null) {
      await parent.assert();
      await assertUnchanged();
      await fs.unlink(filename);
      await syncExactDirectory(parent.directory);
      await parent.assert();
      return;
    }
    const data = await this.captured(`${direction}-${index}`, desired, maximumFile);
    try {
      const temporary = path.join(parent.directory, `.orbis-settings-${this.current.id}-${index}.tmp`);
      await createPrivateFile(temporary, data, { mode: desired.mode });
      await parent.assert();
      // Maintenance excludes Orbis writers; detect independent edits made during decryption and staging.
      await assertUnchanged();
      await fs.rename(temporary, filename);
      await syncExactDirectory(parent.directory);
      await parent.assert();
    } finally {
      data.fill(0);
    }
  }
  private async clearTemporary(index: number) {
    const entry = this.current.files[index];
    if (!entry) throw fail();
    let parent: Awaited<ReturnType<SettingsBackupTransaction['parent']>>;
    try {
      parent = await this.parent(entry.relative);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    const temporary = path.join(parent.directory, `.orbis-settings-${this.current.id}-${index}.tmp`);
    const file = await readPrivateFile(temporary, { maximum: maximumFile, forbidden: 0o022, exact: true, fail }).catch(absent);
    if (!file) return;
    const { bytes, info } = file;
    const mode = Number(info.mode & 0o777n);
    try {
      let verified = [entry.before, entry.after].some(
        (value) => value && value.bytes === bytes.length && value.sha256 === sha256Hex(bytes) && value.mode === mode,
      );
      for (const direction of ['before', 'after'] as const) {
        const expected = entry[direction];
        if (verified || mode !== 0o600 || !expected || bytes.length >= expected.bytes) continue;
        const full = await this.captured(`${direction}-${index}`, expected, maximumFile);
        verified = bytes.equals(full.subarray(0, bytes.length));
        full.fill(0);
      }
      if (!verified) throw fail();
    } finally {
      bytes.fill(0);
    }
    await parent.assert();
    const current = await fs.lstat(temporary, { bigint: true });
    if (current.dev !== info.dev || current.ino !== info.ino || current.ctimeNs !== info.ctimeNs) throw fail();
    await fs.unlink(temporary);
    await syncExactDirectory(parent.directory);
  }
  async applyFiles(signal: AbortSignal) {
    if (this.current.phase !== 'prepared') throw fail();
    await this.save({ phase: 'applying' });
    for (let index = 0; index < this.current.files.length; index++) await this.restoreFile(index, 'after', signal);
  }
  async complete() {
    if (this.current.phase !== 'applying') throw fail();
    await this.save({ phase: 'complete' });
  }
  /** Reads a file as it was captured, and as the journal describes it. The caller clears it after use. */
  private async captured(name: string, expected: { bytes: number; sha256: string }, maximum = 1048576) {
    const key = await recoveryKey(path.dirname(this.directory), false);
    try {
      if (key.length !== 32) throw fail();
      const encrypted = await readPrivate(path.join(this.directory, `${name}.orbis`), maximum + 52);
      const bytes = await backupMetadataBytes(encrypted, key.toString('base64url'), true, maximum);
      if (bytes.length !== expected.bytes || sha256Hex(bytes) !== expected.sha256) {
        bytes.fill(0);
        throw fail();
      }
      return bytes;
    } finally {
      key.fill(0);
    }
  }
  async runtimeBefore(): Promise<Buffer | null> {
    return this.current.runtimeBefore ? this.captured('runtime-before', this.current.runtimeBefore) : null;
  }
  async rollback(signal: AbortSignal, beforeFinish?: () => Promise<void>, notes: string[] = []) {
    if (this.current.phase === 'complete' || this.current.phase === 'rolled-back') throw fail();
    await this.save({ phase: 'rolling-back' });
    try {
      for (let index = this.current.files.length - 1; index >= 0; index--) await this.restoreFile(index, 'before', signal);
      await beforeFinish?.();
      await this.save({ phase: 'rolled-back', notes });
    } catch (error) {
      await this.save({ phase: 'recovery' }).catch(() => undefined);
      throw error;
    }
  }
}
