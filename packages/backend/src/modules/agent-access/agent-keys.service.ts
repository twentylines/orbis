import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { SHA256, UUID_V4, sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { ConflictException, Injectable, NotFoundException, type OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { type } from 'arktype';
import { UserRepository } from '../user/user.repository';
import { AGENT_RIGHTS, type AgentRight } from './agent-tickets';
import { AGENT_ACCESS, type AgentAccess } from './agent-tools';

const maximumKeys = 20;
const dayMs = 24 * 60 * 60_000;
const lastUsedStepMs = 60 * 60_000;
const token = /^orbis_[A-Za-z0-9_-]{43}$/;

const timestamp = type('number.integer >= 0');
const storedKeys = type({
  version: '1',
  keys: type({
    id: UUID_V4,
    name: '1 <= string <= 40',
    access: type.enumerated(...AGENT_ACCESS),
    'rights?': type.enumerated(...AGENT_RIGHTS).array(),
    digest: SHA256,
    userId: 'number.integer > 0',
    account: SHA256,
    createdAt: timestamp,
    expiresAt: timestamp,
    lastUsedAt: timestamp.or('null'),
  }).array(),
});
type StoredKey = (typeof storedKeys.infer)['keys'][number];

/** Changes with the password, so a new password disconnects every AI app. */
const accountBinding = (user: { id: number; password: string }) => sha256Hex(`${user.id}:${user.password}`);

@Injectable()
export class AgentKeysService implements OnModuleDestroy {
  private readonly writes = new KeyedQueue();

  constructor(
    private readonly config: ConfigurationService,
    private readonly users: UserRepository,
    private readonly logger: LoggerService,
  ) {}

  async onModuleDestroy() {
    await this.writes.settled('keys');
  }

  private file() {
    return path.join(this.config.get('directories').dataDir, 'state', 'agent-keys.json');
  }

  private async load(): Promise<StoredKey[]> {
    try {
      const file = await readPrivateFile(this.file(), { maximum: 64 * 1024 }).catch(absent);
      return file ? storedKeys.assert(JSON.parse(file.bytes.toString())).keys : [];
    } catch (error) {
      this.logger.error('The list of connected AI apps could not be read', error);
      throw new ServiceUnavailableException('The list of connected AI apps could not be read. The Orbis log has the reason.');
    }
  }

  /** Waits for a write in progress, because a file that is just being replaced counts as unsafe to read. */
  private read() {
    return this.writes.run('keys', () => this.load());
  }

  private change(edit: (keys: StoredKey[]) => StoredKey[]) {
    return this.writes.run('keys', async () => {
      const keys = edit(await this.load());
      await writePrivateFile(this.file(), JSON.stringify({ version: 1, keys }));
    });
  }

  async list(userId: number) {
    const now = Date.now();
    const user = await this.users.getUserById(userId);
    const account = user ? accountBinding(user) : undefined;
    return (await this.read())
      .filter((key) => key.userId === userId)
      .map(({ id, name, access, rights = [], createdAt, expiresAt, lastUsedAt, account: bound }) => ({
        id,
        name,
        access,
        rights,
        createdAt,
        expiresAt,
        lastUsedAt,
        active: expiresAt > now && bound === account,
      }));
  }

  async create(user: { id: number; password: string }, name: string, access: AgentAccess, days: number) {
    const secret = `orbis_${randomBytes(32).toString('base64url')}`;
    const now = Date.now();
    const key: StoredKey = {
      id: randomUUID(),
      name,
      access,
      digest: sha256Hex(secret),
      userId: user.id,
      account: accountBinding(user),
      createdAt: now,
      expiresAt: now + days * dayMs,
      lastUsedAt: null,
    };
    await this.change((keys) => {
      if (keys.length >= maximumKeys) throw new ConflictException(`Up to ${maximumKeys} AI apps can be connected. Remove one first.`);
      return [...keys, key];
    });
    return { id: key.id, key: secret, expiresAt: key.expiresAt };
  }

  async allow(userId: number, id: string, right: AgentRight, allowed: boolean) {
    const user = allowed ? await this.users.getUserById(userId) : undefined;
    return this.change((keys) => {
      const known = keys.find((key) => key.id === id && key.userId === userId);
      if (!known) throw new NotFoundException('This AI app is no longer connected.');
      if (allowed && (!user?.operator || known.expiresAt <= Date.now() || known.account !== accountBinding(user)))
        throw new ConflictException('Connect this AI app again before allowing more access.');
      if (allowed && right === 'publish-themes' && known.access === 'view')
        throw new ConflictException('Connect with Manage or Full Control before allowing publishing.');
      if (allowed && right !== 'publish-themes' && right !== 'files' && known.access !== 'full')
        throw new ConflictException('Connect with Full Control before allowing these operations.');
      const rights = [...(known.rights ?? []).filter((entry) => entry !== right), ...(allowed ? [right] : [])];
      return keys.map((key) => (key === known ? { ...key, rights } : key));
    });
  }

  remove(userId: number, id: string) {
    return this.change((keys) => {
      const kept = keys.filter((key) => key.id !== id || key.userId !== userId);
      if (kept.length === keys.length) throw new NotFoundException('This AI app is no longer connected.');
      return kept;
    });
  }

  async isOperator(userId: number) {
    return (await this.users.getUserById(userId))?.operator === true;
  }

  async verify(authorization: string | undefined) {
    const secret = /^Bearer (\S+)$/i.exec(authorization ?? '')?.[1];
    if (!secret || !token.test(secret)) return undefined;
    const digest = sha256Hex(secret);
    const key = await this.activeKey(digest);
    if (!key) return undefined;
    const now = Date.now();
    if (now - (key.lastUsedAt ?? 0) >= lastUsedStepMs)
      void this.change((keys) => keys.map((item) => (item.id === key.id ? { ...item, lastUsedAt: now } : item))).catch((error) =>
        this.logger.warn(`The last use of an AI app could not be noted: ${String(error)}`),
      );
    const fullControl =
      key.access === 'full'
        ? async (right?: AgentRight) => {
            const current = await this.activeKey(digest);
            return current?.access === 'full' && (!right || current.rights?.includes(right) === true);
          }
        : undefined;
    const fileAccess = async () => !!(await this.activeKey(digest))?.rights?.includes('files');
    return { fileAccess, connectionId: key.id, userId: key.userId, name: key.name, access: key.access, rights: key.rights ?? [], fullControl };
  }

  private async activeKey(digest: string) {
    const now = Date.now();
    const key = (await this.read()).find((item) => item.digest === digest);
    if (!key || key.expiresAt <= now) return undefined;
    const user = await this.users.getUserById(key.userId);
    if (!user?.operator || accountBinding(user) !== key.account) return undefined;
    return key;
  }
}
