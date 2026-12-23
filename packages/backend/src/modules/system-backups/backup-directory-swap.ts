import { UUID_V4 } from '@/common/values';
import { validBackupLinkTarget } from '../backups/backup-links';
import fs, { constants } from 'node:fs/promises';
import path from 'node:path';
import { type } from 'arktype';
import { BackupRequirementError, privateBackupDirectory } from './backup-files';
import { readPrivateFile, exists, absent } from '@/common/read-private-file';
import { syncExactDirectory, syncFile } from '@/common/sync-directory';
import { writePrivateFile } from '@/common/write-private-file';

const prefix = '.orbis-restore-';
const maximumNames = 250_000;
const maximumPathBytes = 32 * 1024 * 1024;
const maximumJournalBytes = 64 * 1024 * 1024;
const failed = () => new BackupRequirementError('The restore files need recovery. Keep apps stopped until recovery has completed.');
const component = (name: unknown): name is string =>
  typeof name === 'string' &&
  name.length > 0 &&
  Buffer.byteLength(name) <= 255 &&
  name !== '.' &&
  name !== '..' &&
  !name.includes('/') &&
  !name.includes('\\') &&
  !/[\uD800-\uDFFF]/u.test(name) &&
  !Array.from(name).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const topLevelComponent = (name: unknown): name is string => component(name) && !name.startsWith(prefix);
const number = type(/^[0-9]{1,32}$/);
const account = '0 <= number.integer <= 4294967295';
const names = type('string[]')
  .atMostLength(maximumNames)
  .narrow((value) => value.every(topLevelComponent) && new Set(value).size === value.length);
const planSchema = type({
  version: '1',
  id: type(UUID_V4),
  root: 'string',
  device: number,
  inode: number,
  original: { uid: account, gid: account, mode: '0 <= number.integer <= 511' },
  incoming: names,
  previous: names,
  phase: "'staging' | 'prepared' | 'promoting' | 'rolling-back' | 'rolled-back' | 'committed'",
}).onDeepUndeclaredKey('reject');
const intentSchema = type({ kind: "'backup' | 'promote'", name: 'string', device: number, inode: number }).onUndeclaredKey('reject');
type Plan = typeof planSchema.infer;
type Intent = typeof intentSchema.infer;
type FileIdentity = Pick<Intent, 'device' | 'inode'>;
const pathBytes = (value: string[]) => value.reduce((bytes, name) => bytes + Buffer.byteLength(name), 0);
const inside = (root: string, target: string) => target === root || target.startsWith(`${root}${path.sep}`);

async function directoryNames(directory: string) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    return (await fs.readdir(directory, { encoding: 'buffer' })).map((name) => decoder.decode(name));
  } catch {
    throw failed();
  }
}
async function privateJson(file: string, value: unknown, exclusive = false) {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > maximumJournalBytes) throw failed();
  await writePrivateFile(file, encoded, { exclusive });
}
const privateFile = async (file: string) => (await readPrivateFile(file, { maximum: maximumJournalBytes, fail: failed })).bytes;
// The caller must hold the durable restore lock and stop every writer before preparing or moving files.
export class BackupDirectorySwap {
  private constructor(
    private readonly journal: string,
    private readonly plan: Plan,
  ) {}
  get incomingDirectory() {
    return path.join(this.plan.root, `${prefix}${this.plan.id}.incoming`);
  }
  private get previousDirectory() {
    return path.join(this.plan.root, `${prefix}${this.plan.id}.previous`);
  }
  private get planFile() {
    return path.join(this.journal, 'swap.json');
  }
  private get eventFile() {
    return path.join(this.journal, 'moves.ndjson');
  }

  static async create(options: { id: string; root: string; journal: string }) {
    if (!UUID_V4.test(options.id) || !path.isAbsolute(options.root) || !path.isAbsolute(options.journal)) throw failed();
    const root = path.resolve(options.root);
    const journal = path.resolve(options.journal);
    if (inside(root, journal) || Buffer.byteLength(root) > 4096 || Buffer.byteLength(journal) > 4096) throw failed();
    if ((await fs.realpath(root)) !== root) throw failed();
    const stat = await fs.lstat(root, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw failed();
    const previous = await directoryNames(root);
    if (!names.allows(previous)) throw failed();
    const plan: Plan = {
      version: 1,
      id: options.id,
      root,
      device: String(stat.dev),
      inode: String(stat.ino),
      original: { uid: Number(stat.uid), gid: Number(stat.gid), mode: Number(stat.mode & 0o777n) },
      incoming: [],
      previous,
      phase: 'staging',
    };
    if (pathBytes(previous) > maximumPathBytes || Buffer.byteLength(JSON.stringify(plan)) > maximumJournalBytes - 128) throw failed();
    await fs.lstat(path.dirname(journal));
    await privateBackupDirectory(path.dirname(journal));
    await fs.mkdir(journal, { mode: 0o700 });
    await privateBackupDirectory(journal);
    await syncExactDirectory(path.dirname(journal));
    const swap = new BackupDirectorySwap(journal, plan);
    await privateJson(swap.planFile, plan, true);
    await fs.mkdir(swap.incomingDirectory, { mode: 0o700 });
    await fs.mkdir(swap.previousDirectory, { mode: 0o700 });
    const events = await fs.open(swap.eventFile, 'wx', 0o600);
    try {
      await events.sync();
    } finally {
      await events.close();
    }
    await syncExactDirectory(root);
    await syncExactDirectory(journal);
    return swap;
  }

  static async open(journal: string, expected?: { id: string; root: string }) {
    await privateBackupDirectory(journal);
    const bytes = await privateFile(path.join(journal, 'swap.json')).catch(() => {
      throw failed();
    });
    const value = type('string.json.parse').to(planSchema)(bytes.toString('utf8'));
    if (
      value instanceof type.errors ||
      !path.isAbsolute(value.root) ||
      Buffer.byteLength(value.root) > 4096 ||
      path.resolve(value.root) !== value.root ||
      inside(value.root, path.resolve(journal)) ||
      pathBytes([...value.incoming, ...value.previous]) > maximumPathBytes
    )
      throw failed();
    if (expected && (value.id !== expected.id || value.root !== expected.root)) throw failed();
    const swap = new BackupDirectorySwap(journal, value);
    await swap.checkRoot();
    return swap;
  }
  private async checkRoot() {
    if ((await fs.realpath(this.plan.root)) !== this.plan.root) throw failed();
    const root = await fs.lstat(this.plan.root, { bigint: true });
    if (!root.isDirectory() || String(root.dev) !== this.plan.device || String(root.ino) !== this.plan.inode) throw failed();
    for (const directory of [this.incomingDirectory, this.previousDirectory]) {
      if (await exists(directory)) await privateBackupDirectory(directory);
      else if (!['staging', 'rolling-back', 'rolled-back', 'committed'].includes(this.plan.phase)) throw failed();
    }
  }
  private async rootNames() {
    const own = [this.incomingDirectory, this.previousDirectory].map((directory) => path.basename(directory));
    return (await directoryNames(this.plan.root)).filter((name) => !own.includes(name));
  }
  private async save(phase: Plan['phase']) {
    await privateJson(this.planFile, { ...this.plan, phase });
    this.plan.phase = phase;
  }
  private async refresh() {
    const current = (await BackupDirectorySwap.open(this.journal)).plan;
    const identity = (plan: Plan) => [plan.id, plan.root, plan.device, plan.inode, plan.original, plan.previous];
    if (JSON.stringify(identity(current)) !== JSON.stringify(identity(this.plan))) throw failed();
    this.plan.phase = current.phase;
    this.plan.incoming = current.incoming;
  }
  async seal(signal: AbortSignal) {
    signal.throwIfAborted();
    await this.refresh();
    if (this.plan.phase !== 'staging') throw failed();
    await this.checkRoot();
    if (!(await exists(this.incomingDirectory)) || !(await exists(this.previousDirectory))) throw failed();
    const incoming = await directoryNames(this.incomingDirectory);
    if (!names.allows(incoming) || pathBytes([...incoming, ...this.plan.previous]) > maximumPathBytes) throw failed();
    let entries = 0;
    let visitedBytes = 0;
    const visit = async (file: string): Promise<void> => {
      signal.throwIfAborted();
      entries++;
      visitedBytes += Buffer.byteLength(path.relative(this.incomingDirectory, file));
      if (entries > maximumNames || visitedBytes > maximumPathBytes) throw failed();
      const stat = await fs.lstat(file, { bigint: true });
      if (String(stat.dev) !== this.plan.device) throw failed();
      if (stat.isSymbolicLink()) {
        const target = await fs.readlink(file);
        if (!validBackupLinkTarget(target)) throw failed();
        const after = await fs.lstat(file, { bigint: true });
        if (after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs || (await fs.readlink(file)) !== target)
          throw failed();
        return;
      }
      if ((!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink !== 1n)) throw failed();
      if (stat.isDirectory()) {
        for (const name of await directoryNames(file)) {
          if (!component(name)) throw failed();
          await visit(path.join(file, name));
        }
        await syncExactDirectory(file);
      } else await syncFile(file);
    };
    for (const name of incoming) await visit(path.join(this.incomingDirectory, name));
    await syncExactDirectory(this.incomingDirectory);
    this.plan.incoming = incoming;
    const estimatedEvents = [...incoming, ...this.plan.previous].reduce(
      (bytes, name) => bytes + Buffer.byteLength(JSON.stringify({ kind: 'promote', name, device: '9'.repeat(32), inode: '9'.repeat(32) })) + 1,
      0,
    );
    if (Buffer.byteLength(JSON.stringify(this.plan)) > maximumJournalBytes - 128 || estimatedEvents > maximumJournalBytes) throw failed();
    signal.throwIfAborted();
    await this.save('prepared');
    signal.throwIfAborted();
  }
  private async readIntents() {
    const bytes = await privateFile(this.eventFile);
    const last = bytes.lastIndexOf(10);
    const complete = last < 0 ? Buffer.alloc(0) : bytes.subarray(0, last + 1);
    if (bytes.length - complete.length > 1024) throw failed();
    const intents: Intent[] = [];
    const seen = new Set<string>();
    const previous = new Set(this.plan.previous);
    const incoming = new Set(this.plan.incoming);
    let promoting = false;
    for (const line of new TextDecoder('utf-8', { fatal: true }).decode(complete).split('\n').filter(Boolean)) {
      const item = type('string.json.parse').to(intentSchema)(line);
      if (item instanceof type.errors || !(item.kind === 'backup' ? previous : incoming).has(item.name) || seen.has(`${item.kind}/${item.name}`))
        throw failed();
      if (item.kind === 'promote') {
        if (!promoting && intents.length !== previous.size) throw failed();
        promoting = true;
      } else if (promoting) throw failed();
      seen.add(`${item.kind}/${item.name}`);
      intents.push(item);
    }
    return intents;
  }
  private async intent(kind: Intent['kind'], name: string, source: string) {
    const stat = await fs.lstat(source, { bigint: true });
    const item: Intent = { kind, name, device: String(stat.dev), inode: String(stat.ino) };
    const output = await fs.open(this.eventFile, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
    try {
      await output.writeFile(`${JSON.stringify(item)}\n`);
      await output.sync();
    } finally {
      await output.close();
    }
    return item;
  }
  private async matches(file: string, identity: FileIdentity) {
    const stat = await fs.lstat(file, { bigint: true }).catch(absent);
    return stat !== null && String(stat.dev) === identity.device && String(stat.ino) === identity.inode;
  }
  private async move(from: string, to: string, identity: FileIdentity) {
    await this.checkRoot();
    if (!(await this.matches(from, identity)) || (await exists(to))) throw failed();
    await fs.rename(from, to);
    await syncExactDirectory(path.dirname(from));
    await syncExactDirectory(path.dirname(to));
  }
  async promote(signal: AbortSignal) {
    signal.throwIfAborted();
    await this.refresh();
    if (this.plan.phase !== 'prepared') throw failed();
    await this.checkRoot();
    if ((await privateFile(this.eventFile)).length) throw failed();
    const current = await this.rootNames();
    const previous = new Set(this.plan.previous);
    if (current.length !== previous.size || current.some((name) => !previous.has(name))) throw failed();
    signal.throwIfAborted();
    await this.save('promoting');
    for (const name of this.plan.previous) {
      signal.throwIfAborted();
      const source = path.join(this.plan.root, name);
      const intent = await this.intent('backup', name, source);
      await this.move(source, path.join(this.previousDirectory, name), intent);
    }
    for (const name of this.plan.incoming) {
      signal.throwIfAborted();
      const source = path.join(this.incomingDirectory, name);
      const intent = await this.intent('promote', name, source);
      await this.move(source, path.join(this.plan.root, name), intent);
    }
    signal.throwIfAborted();
  }
  async rollback() {
    await this.refresh();
    if (this.plan.phase === 'committed') throw failed();
    await this.checkRoot();
    if (this.plan.phase === 'rolled-back') return;
    const intents = (await exists(this.eventFile)) ? await this.readIntents() : [];
    const originals = new Map(intents.filter((item) => item.kind === 'backup').map((item) => [item.name, item]));
    await this.save('rolling-back');
    for (const item of intents.filter((item) => item.kind === 'promote').reverse()) {
      const incoming = path.join(this.incomingDirectory, item.name);
      const target = path.join(this.plan.root, item.name);
      const previous = path.join(this.previousDirectory, item.name);
      const hasIncoming = await exists(incoming);
      const hasTarget = await exists(target);
      if (hasIncoming && !(await this.matches(incoming, item))) throw failed();
      if (hasTarget) {
        if (await this.matches(target, item)) {
          if (hasIncoming) throw failed();
          await this.move(target, incoming, item);
        } else {
          const original = originals.get(item.name);
          if (!original || !(await this.matches(target, original)) || (await exists(previous))) throw failed();
        }
      }
    }
    for (const item of intents.filter((item) => item.kind === 'backup').reverse()) {
      const previous = path.join(this.previousDirectory, item.name);
      const target = path.join(this.plan.root, item.name);
      if (await exists(previous)) await this.move(previous, target, item);
      else if (!(await this.matches(target, item))) throw failed();
    }
    const current = await fs.stat(this.plan.root);
    const original = this.plan.original;
    if (current.uid !== original.uid || current.gid !== original.gid) await fs.chown(this.plan.root, original.uid, original.gid);
    await fs.chmod(this.plan.root, original.mode);
    await syncExactDirectory(this.plan.root);
    await this.save('rolled-back');
  }
  async commit() {
    await this.refresh();
    if (this.plan.phase === 'committed') return;
    if (this.plan.phase !== 'promoting') throw failed();
    await this.checkRoot();
    const intents = await this.readIntents();
    const promoted = new Set(intents.filter((item) => item.kind === 'promote').map((item) => item.name));
    if (
      intents.length !== this.plan.previous.length + this.plan.incoming.length ||
      (await directoryNames(this.incomingDirectory)).length ||
      this.plan.incoming.some((name) => !promoted.has(name))
    )
      throw failed();
    for (const item of intents) {
      if (!(await this.matches(path.join(item.kind === 'backup' ? this.previousDirectory : this.plan.root, item.name), item))) throw failed();
    }
    const current = await this.rootNames();
    if (current.length !== promoted.size || current.some((name) => !promoted.has(name))) throw failed();
    await this.save('committed');
  }
  async cleanup() {
    await this.refresh();
    if (!['committed', 'rolled-back'].includes(this.plan.phase)) throw failed();
    await this.checkRoot();
    for (const directory of [this.incomingDirectory, this.previousDirectory]) {
      if (await exists(directory)) {
        await privateBackupDirectory(directory);
        await fs.rm(directory, { recursive: true });
        await syncExactDirectory(this.plan.root);
      }
    }
  }
  async discardPrepared() {
    await this.refresh();
    if (this.plan.phase === 'rolled-back') return this.cleanup();
    if (!['staging', 'prepared'].includes(this.plan.phase) || ((await exists(this.eventFile)) && (await this.readIntents()).length)) throw failed();
    // Inert staging never moved target data. Do not reset root attributes while apps may still be running.
    await this.save('rolled-back');
    await this.cleanup();
  }
}
