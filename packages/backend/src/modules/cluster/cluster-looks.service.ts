import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException, type OnModuleDestroy } from '@nestjs/common';
import { type ServerLook, serverLookSchema } from '@runtipi/common/schemas/cluster';
import { type } from 'arktype';
import { isMissing } from '@/common/read-private-file';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { ClusterStateService, inCharge } from './cluster-state.service';
import { syncId } from './cluster-sync.schema';

const largest = 64 * 1024;
const kinds = [
  ['image/png', (data: Buffer) => data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))],
  ['image/jpeg', (data: Buffer) => data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))],
  ['image/webp', (data: Buffer) => data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP'],
] as const;
const typeOf = (data: Buffer) => kinds.find(([, matches]) => matches(data))?.[0];

const entry = type({
  '+': 'reject',
  id: syncId,
  at: 'number.integer > 0',
  look: serverLookSchema.or('null'),
  'picture?': `string <= ${largest * 2}`,
});
type Entry = typeof entry.infer;
const stored = type({ version: '1', servers: entry.array().atMostLength(64), 'sent?': type({ '[string]': 'number' }) });
type Stored = typeof stored.infer;
export const looksCommand = 'server-look';
const again = 10 * 60_000;

function checkedPicture(picture: string) {
  const data = /^[A-Za-z0-9+/]+={0,2}$/.test(picture) ? Buffer.from(picture, 'base64') : null;
  if (!data?.length || data.length > largest || !typeOf(data)) throw new BadRequestException('Choose a PNG, JPEG or WebP picture.');
  return data;
}

/** The picture everybody sees for a server. Whoever is in charge chooses it, and the paired servers learn it. */
@Injectable()
export class ClusterLooksService implements OnModuleDestroy {
  private cached?: Stored;
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private readonly later = new Map<string, number>();

  constructor(
    private readonly state: ClusterStateService,
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.share(), 60_000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private file() {
    return path.join(this.config.get('directories').dataDir, 'state', 'cluster-sync', 'looks.json');
  }

  private async load(): Promise<Stored> {
    try {
      const value = stored(JSON.parse(await fs.readFile(this.file(), 'utf8')));
      if (!(value instanceof type.errors)) return value;
      this.logger.warn('The pictures of the servers could not be read. They start again.');
    } catch (error) {
      if (!isMissing(error) && !(error instanceof SyntaxError)) throw error;
    }
    return { version: 1, servers: [] };
  }

  private change<T>(work: (value: Stored) => T | Promise<T>): Promise<T> {
    const pending = this.queue.then(async () => {
      this.cached ??= await this.load();
      const next = structuredClone(this.cached);
      const result = await work(next);
      if (JSON.stringify(next) !== JSON.stringify(this.cached)) {
        await fs.mkdir(path.dirname(this.file()), { recursive: true, mode: 0o700 });
        await writePrivateFile(this.file(), `${JSON.stringify(next)}\n`);
        this.cached = next;
      }
      return result;
    });
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  async all(): Promise<Map<string, ServerLook>> {
    this.cached ??= await this.change((value) => value);
    return new Map(this.cached.servers.flatMap(({ id, look }) => (look ? [[id, look] as const] : [])));
  }

  async picture(id: string) {
    this.cached ??= await this.change((value) => value);
    const found = this.cached.servers.find((server) => server.id === id);
    if (!found?.picture || found.look?.kind !== 'picture') throw new NotFoundException('This server has no picture of its own.');
    const data = Buffer.from(found.picture, 'base64');
    return { data, mime: typeOf(data) ?? 'application/octet-stream' };
  }

  /** `picture` is a new one. Without it a look that names a picture keeps the one from before. */
  async choose(id: string, raw: unknown) {
    const cluster = await this.state.read();
    if (cluster.role !== 'standalone' && !inCharge(cluster))
      throw new ForbiddenException(`Change this on ${cluster.admin?.name ?? 'the main server'}.`);
    if (id !== cluster.id && !cluster.peers.some((peer) => peer.id === id)) throw new NotFoundException('Paired server not found.');
    const asked = type({ '+': 'reject', look: serverLookSchema.or('null'), 'picture?': 'string' })(raw);
    if (asked instanceof type.errors) throw new BadRequestException('Choose one of the server pictures.');
    const known = new Set([cluster.id, ...cluster.peers.map((peer) => peer.id)]);
    await this.change((value) => {
      const before = value.servers.find((server) => server.id === id);
      let look = asked.look;
      let picture: string | undefined;
      if (look?.kind === 'picture') {
        picture = asked.picture ?? before?.picture;
        if (!picture) throw new BadRequestException('Choose a picture.');
        look = { kind: 'picture', picture: createHash('sha256').update(checkedPicture(picture)).digest('hex').slice(0, 16) };
      }
      const next: Entry = { id, at: Math.max(Date.now(), (before?.at ?? 0) + 1), look, ...(picture && { picture }) };
      value.servers = [...value.servers.filter((server) => server.id !== id && known.has(server.id)), next];
      value.sent = Object.fromEntries(Object.entries(value.sent ?? {}).filter(([peer]) => known.has(peer)));
    });
    this.later.clear();
    void this.share();
    return { look: (await this.all()).get(id) ?? null };
  }

  /** From the server in charge. The newest choice counts. */
  receive(raw: unknown) {
    const next = entry(raw);
    if (next instanceof type.errors) throw new BadRequestException('Unsupported server picture.');
    if (next.look?.kind === 'picture') {
      if (!next.picture) throw new BadRequestException('Unsupported server picture.');
      checkedPicture(next.picture);
    }
    return this.change((value) => {
      const before = value.servers.find((server) => server.id === next.id);
      if (before && before.at >= next.at) return { kept: true };
      value.servers = [...value.servers.filter((server) => server.id !== next.id), next].slice(-64);
      return { kept: true };
    });
  }

  /** Servers that were away or older learn it later. */
  async share() {
    try {
      const cluster = await this.state.read();
      if (cluster.role === 'standalone' || !inCharge(cluster)) return;
      const { servers, sent = {} } = await this.change((value) => structuredClone(value));
      await Promise.all(
        cluster.peers.map(async (peer) => {
          const news = servers.filter(({ at }) => at > (sent[peer.id] ?? 0)).sort((a, b) => a.at - b.at);
          if (!news.length || (this.later.get(peer.id) ?? 0) > Date.now()) return;
          try {
            for (const payload of news) await this.state.send(peer.id, { action: 'command', command: looksCommand, payload });
            const newest = news.at(-1)?.at ?? 0;
            await this.change((value) => {
              value.sent = { ...value.sent, [peer.id]: newest };
            });
          } catch {
            this.later.set(peer.id, Date.now() + again);
          }
        }),
      );
    } catch (error) {
      this.logger.warn(`The pictures of the servers could not be shared. ${error instanceof Error ? error.message : ''}`.trim());
    }
  }
}
