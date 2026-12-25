import fs from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { BadRequestException, Injectable, type OnModuleDestroy, type OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { type } from 'arktype';
import { debounceTime, type Subscription } from 'rxjs';
import { validateAppUrn } from '@/common/helpers/app-helpers';
import { isMissing, readPrivateFile } from '@/common/read-private-file';
import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { SSEService } from '@/core/sse/sse.service';
import { AppsService } from '../apps/apps.service';
import { PlatformAccessService } from '../platform-access/platform-access.service';
import { pairingId } from './cluster-certificate';
import { type ClusterState, ClusterStateService } from './cluster-state.service';
import { ClusterNotCarriedOutException } from './cluster-transport';

const minute = 60_000;
/** An unchanged list is sent again, so that the other server knows that this one is still there. */
const heartbeat = 5 * minute;
const silence = 11 * minute;
/** An older Orbis does not know the message. It may be updated at any time. */
const refusedPause = 10 * minute;
/** A request may have 100 KB in total. */
const listLimit = 90_000;

/** An address that is not set can be empty. */
const hostname = type(/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i).or("''");
const port = type('1 <= number.integer <= 65535');
const urn = type('string <= 256').narrow((value) => {
  try {
    return Boolean(validateAppUrn(value));
  } catch {
    return false;
  }
});
const sharedApp = type({
  '+': 'delete',
  app: {
    '+': 'delete',
    id: 'number.integer',
    createdAt: 'number.integer',
    status: 'string <= 32',
    version: 'number.integer',
    ignoredVersion: 'number.integer | null',
    port: port.or('null'),
    openPort: 'boolean',
    exposed: 'boolean',
    exposedLocal: 'boolean',
    domain: hostname.or('null'),
  },
  info: {
    '+': 'delete',
    urn,
    name: '1 <= string <= 200',
    available: 'boolean',
    'categories?': type('string <= 64').array().atMostLength(32),
    'no_gui?': 'boolean',
    'url_suffix?': type('string <= 512').narrow((value) => value === '' || /^\/[!-~]*$/.test(value)),
    'port?': port,
    'https?': 'boolean',
    'dynamic_config?': 'boolean',
  },
  metadata: { '+': 'delete', latestVersion: 'number', 'localSubdomain?': type('string <= 253').or('null') },
});
const shareSchema = type({
  '+': 'delete',
  version: '1',
  installed: 'unknown[] <= 1000',
  omitted: 'number.integer >= 0',
  addresses: {
    '+': 'delete',
    'internalIp?': type('string').narrow((value) => isIP(value) > 0),
    'port?': port,
    'localDomain?': hostname,
    'sslPort?': port,
  },
  'privateAccess?': 'object',
});
const savedSchema = type({ version: '1', pairing: 'string', at: 'number', share: shareSchema });
type Share = typeof shareSchema.infer;
type Saved = typeof savedSchema.infer;
type Inventory = { installed: unknown[]; addresses: object; actions?: string[]; omitted?: number; offline?: { since?: number } };

const readShare = (value: unknown) => {
  const share = shareSchema(value);
  if (share instanceof type.errors) return undefined;
  return { ...share, installed: share.installed.flatMap((entry) => (sharedApp.allows(entry) ? [sharedApp.assert(entry)] : [])) };
};

/**
 * Lets paired servers open each other's apps. The admin server reads the apps of its members whenever it needs them.
 * A member cannot ask the admin server for anything, so that one sends its own list along the same signed way.
 */
@Injectable()
export class ClusterSharedAppsService implements OnModuleInit, OnModuleDestroy {
  private readonly sent = new Map<string, { hash: string; next: number }>();
  private readonly seen = new Map<string, { at: number; inventory: Inventory }>();
  private received?: Promise<Saved | undefined>;
  private readonly started = Date.now();
  private timer?: NodeJS.Timeout;
  private changes?: Subscription;
  private sharing?: Promise<void>;

  constructor(
    private readonly state: ClusterStateService,
    private readonly apps: AppsService,
    private readonly config: ConfigurationService,
    private readonly access: PlatformAccessService,
    private readonly events: SSEService,
    private readonly logger: LoggerService,
  ) {}

  onModuleInit() {
    const share = () =>
      void this.share().catch((error) => this.logger.warn('The apps of this server could not be sent to its paired servers.', error));
    this.timer = setInterval(share, minute);
    this.timer.unref();
    this.changes = this.events.getTopicObservable('app').pipe(debounceTime(2000)).subscribe(share);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    this.changes?.unsubscribe();
  }

  /** What a paired server may know about the apps here. Settings and secrets of an app are never part of it. */
  async inventory() {
    const settings = this.config.get('userSettings');
    return {
      installed: (await this.apps.getInstalledApps({ includeDescription: false })).map(({ app, info, metadata }) => ({
        app: {
          id: app.id,
          createdAt: app.createdAt,
          status: app.status,
          version: app.version,
          ignoredVersion: app.ignoredVersion,
          port: app.port,
          openPort: app.openPort,
          exposed: app.exposed,
          exposedLocal: app.exposedLocal,
          domain: app.domain,
        },
        info: {
          urn: info.urn,
          name: info.name,
          available: info.available,
          categories: info.categories,
          no_gui: info.no_gui,
          url_suffix: info.url_suffix,
          port: info.port,
          https: info.https,
          dynamic_config: info.dynamic_config,
        },
        metadata: { latestVersion: metadata.latestVersion, localSubdomain: metadata.localSubdomain },
      })),
      addresses: { internalIp: settings.internalIp, port: settings.port, localDomain: settings.localDomain, sslPort: settings.sslPort },
    };
  }

  /** The admin server sends its apps to every member that does not have the current list. */
  share() {
    this.sharing ??= this.sendAll().finally(() => {
      this.sharing = undefined;
    });
    return this.sharing;
  }

  private async sendAll() {
    const state = await this.state.read();
    const pairings = new Map(state.role === 'admin' ? state.peers.map((peer) => [pairingId(state.id, peer.id, peer.secret), peer.id]) : []);
    for (const pairing of this.sent.keys()) if (!pairings.has(pairing)) this.sent.delete(pairing);
    if (!pairings.size) return;
    const share = await this.prepare();
    const hash = sha256Hex(JSON.stringify(share));
    await Promise.all(
      [...pairings].map(async ([pairing, id]) => {
        const last = this.sent.get(pairing);
        if (last && last.next > Date.now() && (last.hash === hash || last.hash === '')) return;
        try {
          await this.state.send(id, { action: 'share-apps', share }, pairing);
          this.sent.set(pairing, { hash, next: Date.now() + heartbeat });
        } catch (error) {
          const refused = error instanceof ClusterNotCarriedOutException && error.kind === 'refused';
          this.sent.set(pairing, { hash: '', next: Date.now() + (refused ? refusedPause : 0) });
        }
      }),
    );
  }

  private async prepare(): Promise<Share> {
    const { installed, addresses } = await this.inventory();
    const { dashboardUrl } = await this.access.status(undefined);
    const launches = dashboardUrl ? await this.access.launches() : undefined;
    const share = {
      version: 1 as const,
      installed: [] as unknown[],
      omitted: 0,
      addresses,
      ...(launches && dashboardUrl ? { privateAccess: { version: 1, dashboardUrl, apps: {} as Record<string, unknown> } } : {}),
    };
    let size = Buffer.byteLength(JSON.stringify(share));
    for (const entry of installed) {
      const route = launches?.apps[entry.info.urn];
      size += Buffer.byteLength(JSON.stringify([entry, entry.info.urn, route]));
      if (size > listLimit) {
        share.omitted = installed.length - share.installed.length;
        break;
      }
      share.installed.push(entry);
      if (route && share.privateAccess) share.privateAccess.apps[entry.info.urn] = route;
    }
    return share;
  }

  private file() {
    return path.join(this.config.get('directories').dataDir, 'state', 'cluster-shared-apps.json');
  }

  private load() {
    this.received ??= readPrivateFile(this.file(), { maximum: 1024 * 1024 }).then(
      ({ bytes }) => {
        const saved = savedSchema(JSON.parse(bytes.toString()));
        const share = saved instanceof type.errors ? undefined : readShare(saved.share);
        return saved instanceof type.errors || !share ? undefined : { ...saved, share };
      },
      (error) => {
        if (!isMissing(error)) this.logger.warn('The saved app list of the admin server could not be read. The next one replaces it.', error);
        return undefined;
      },
    );
    return this.received.catch(() => undefined);
  }

  /** A member takes over the list of its admin server. */
  async receive(value: unknown, pairing: string) {
    const share = readShare(value);
    if (!share) throw new BadRequestException('Check the shared app list.');
    const last = await this.load();
    const next: Saved = { version: 1, pairing, at: Date.now(), share };
    this.received = Promise.resolve(next);
    if (last?.pairing !== pairing || JSON.stringify(last.share) !== JSON.stringify(share)) {
      const file = this.file();
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writePrivateFile(file, `${JSON.stringify(next)}\n`).catch((error) =>
        this.logger.warn('The app list of the admin server could not be saved. It is kept until this server restarts.', error),
      );
    }
    return { received: true };
  }

  private async current(state: ClusterState) {
    if (state.role !== 'member' || !state.admin) return undefined;
    const saved = await this.load();
    return saved?.pairing === pairingId(state.admin.id, state.id, state.admin.secret) ? saved : undefined;
  }

  /** Whether the admin server lets this one open its apps. An older Orbis never does. */
  async offered() {
    return Boolean(await this.current(await this.state.read()));
  }

  /** The private addresses of the admin server's apps, as that server gave them. */
  async privateAccess(state: ClusterState) {
    return (await this.current(state))?.share.privateAccess;
  }

  /** The apps of a paired server. While it is away, the last known ones, with the time of the last contact. */
  async read(id: string): Promise<Inventory> {
    const state = await this.state.read();
    if (state.role === 'member' && id === state.admin?.id) {
      const saved = await this.current(state);
      if (!saved) throw new ServiceUnavailableException(`${state.admin.name} has not sent its apps yet. They appear here by themselves.`);
      const { installed, omitted, addresses } = saved.share;
      const silent = Date.now() - Math.max(saved.at, this.started) > silence;
      // The saved time is only that of the last change, so after a restart nobody knows since when.
      const offline = saved.at > this.started ? { since: saved.at } : {};
      return { installed, addresses, ...(omitted ? { omitted } : {}), ...(silent ? { offline } : {}) };
    }
    try {
      const inventory = await this.state.send<Inventory>(id, { action: 'read', resource: 'apps', params: {} });
      this.seen.set(id, { at: Date.now(), inventory });
      return inventory;
    } catch (error) {
      const last = this.seen.get(id);
      const away = error instanceof ClusterNotCarriedOutException ? error.kind === 'unreachable' : error instanceof ServiceUnavailableException;
      if (!away) throw error;
      return { ...(last?.inventory ?? { installed: [], addresses: {} }), actions: [], offline: last ? { since: last.at } : {} };
    }
  }
}
