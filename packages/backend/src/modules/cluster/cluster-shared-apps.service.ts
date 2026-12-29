import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { type } from 'arktype';
import { debounceTime, merge, tap, type Subscription } from 'rxjs';
import { validateAppUrn } from '@/common/helpers/app-helpers';
import { isMissing, readPrivateFile } from '@/common/read-private-file';
import { isRecord, sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { SSEService } from '@/core/sse/sse.service';
import { AppsService } from '../apps/apps.service';
import { PlatformAccessService } from '../platform-access/platform-access.service';
import { clusterAppActions } from './cluster-app.schema';
import { pairingId } from './cluster-certificate';
import { type ClusterState, ClusterStateService, inCharge } from './cluster-state.service';
import { ClusterNotCarriedOutException, ClusterSuspendedException, privateAddress } from './cluster-transport';

const minute = 60_000;
/** The admin server is heard every minute. */
const silence = 4 * minute;
/** An older Orbis does not know the question, and a server that left does not answer it. Both can change. */
const refusedPause = 10 * minute;
/** A request may have 100 KB in total. */
const listLimit = 90_000;
const maximumApps = 1000;

export type Viewer = { operator?: boolean } | undefined;

/** Who may see the names and addresses of the admin server's apps on a member. */
export const maySeeAdminApps = (viewer: Viewer) => Boolean(viewer);

/** An address that is not set can be empty. */
const hostname = type(/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i).or("''");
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
    'short_desc?': 'string <= 200',
    'version?': 'string <= 128',
    'source?': 'string <= 300',
    'categories?': type('string <= 64').array().atMostLength(32),
    'no_gui?': 'boolean',
    'url_suffix?': type('string <= 512').narrow((value) => value === '' || (/^\/(?!\/)[!-~]*$/.test(value) && !value.includes('\\'))),
    'port?': port,
    'https?': 'boolean',
    'dynamic_config?': 'boolean',
  },
  metadata: {
    '+': 'delete',
    latestVersion: 'number',
    'latestDockerVersion?': 'string <= 128',
    'localSubdomain?': type(/^[a-z0-9_-]{1,253}$/i).or('null'),
  },
});
const address = {
  internalIp: type('string').narrow((value) => privateAddress(value)),
  port,
  localDomain: hostname,
  domain: hostname,
  sslPort: port,
};
type Addresses = { internalIp?: string; port?: number; localDomain?: string; domain?: string; sslPort?: number };
type Inventory = {
  installed: (typeof sharedApp.infer)[];
  addresses: Addresses;
  actions?: string[];
  omitted?: number;
  offline?: { since?: number; quietFor?: number; suspended?: boolean };
};
type Share = { version: 1; installed: unknown[]; omitted: number; addresses: Addresses; privateAccess?: object };
const savedSchema = type({ version: '1', pairing: 'string', at: 'number', hash: 'string', inventory: 'object', 'privateAccess?': 'object' });
type Saved = Omit<typeof savedSchema.infer, 'inventory'> & { inventory: Inventory };

/** Another server only decides about its own apps. What could lead a browser or this page astray is left out and counted. */
function readInventory(value: unknown): Inventory | undefined {
  if (!isRecord(value) || !Array.isArray(value.installed) || !isRecord(value.addresses)) return undefined;
  const offered = value.addresses;
  const omitted = value.omitted === undefined ? 0 : value.omitted;
  if (typeof omitted !== 'number' || !Number.isSafeInteger(omitted) || omitted < 0) return undefined;
  const installed = value.installed.slice(0, maximumApps).flatMap((entry) => {
    const app = sharedApp(entry);
    return app instanceof type.errors ? [] : [app];
  });
  const missing = omitted + value.installed.length - installed.length;
  return {
    installed,
    addresses: Object.fromEntries(Object.entries(address).flatMap(([key, allowed]) => (allowed.allows(offered[key]) ? [[key, offered[key]]] : []))),
    ...(Array.isArray(value.actions)
      ? {
          actions: value.actions
            .slice(0, 32)
            .filter((action): action is string => action === 'logs' || clusterAppActions.some((known) => action === known)),
        }
      : {}),
    ...(missing ? { omitted: missing } : {}),
  };
}

/**
 * Lets paired servers open each other's apps. The admin server reads the apps of its members whenever it needs them.
 * The main server sends its own inventory to managed servers.
 */
@Injectable()
export class ClusterSharedAppsService implements OnModuleInit, OnModuleDestroy {
  private readonly paused = new Map<string, number>();
  private readonly seen = new Map<string, { at: number; inventory: Inventory }>();
  /** When a server first did not answer, since it last did. */
  private readonly quiet = new Map<string, number>();
  private received?: Promise<Saved | undefined>;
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
    this.changes = merge(this.events.getTopicObservable('app'), this.state.members.pipe(tap(() => this.paused.clear())))
      .pipe(debounceTime(2000))
      .subscribe(share);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    this.changes?.unsubscribe();
  }

  /** What a paired server may know about the apps here. Settings and secrets of an app are never part of it. */
  async inventory() {
    const settings = this.config.get('userSettings');
    const { installed, omitted } = await this.apps.getInstalledInventory({ includeDescription: false });
    return {
      ...(omitted ? { omitted } : {}),
      installed: installed.map(({ app, info, metadata }) => ({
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
          short_desc: info.short_desc?.slice(0, 200),
          version: info.version?.slice(0, 128),
          source: info.source?.slice(0, 300),
          available: info.available,
          categories: info.categories,
          no_gui: info.no_gui,
          url_suffix: info.url_suffix,
          port: info.port,
          https: info.https,
          dynamic_config: info.dynamic_config,
        },
        metadata: {
          latestVersion: metadata.latestVersion,
          latestDockerVersion: metadata.latestDockerVersion?.slice(0, 128),
          localSubdomain: metadata.localSubdomain,
        },
      })),
      addresses: {
        internalIp: settings.internalIp,
        port: settings.port,
        localDomain: settings.localDomain,
        domain: settings.domain,
        sslPort: settings.sslPort,
      },
    };
  }

  share() {
    this.sharing ??= this.sendAll().finally(() => {
      this.sharing = undefined;
    });
    return this.sharing;
  }

  private async sendAll() {
    const state = await this.state.read();
    await this.forgetEnded(state);
    const peers = state.role === 'admin' && state.group?.arrangement !== 'equal' ? state.peers : [];
    const pairings = new Map(peers.map((peer) => [pairingId(state.id, peer.id, peer.secret), peer.id]));
    for (const pairing of this.paused.keys()) if (!pairings.has(pairing)) this.paused.delete(pairing);
    const asked = [...pairings].filter(([pairing]) => (this.paused.get(pairing) ?? 0) <= Date.now());
    if (!asked.length) return;
    const share = await this.prepare();
    const hash = sha256Hex(JSON.stringify(share));
    await Promise.all(
      asked.map(async ([pairing, id]) => {
        try {
          const answer = await this.state.send(id, { action: 'offer-apps', hash }, pairing);
          if (!isRecord(answer) || typeof answer.wanted !== 'boolean') throw new ClusterNotCarriedOutException('Unknown answer.', 'refused');
          if (answer.wanted) await this.state.send(id, { action: 'share-apps', share }, pairing);
        } catch (error) {
          if (error instanceof ClusterNotCarriedOutException && error.kind !== 'unreachable') this.paused.set(pairing, Date.now() + refusedPause);
        }
      }),
    );
  }

  private async prepare(): Promise<Share> {
    const { installed, addresses, omitted = 0 } = await this.inventory();
    const { dashboardUrl } = await this.access.status(undefined);
    const launches = dashboardUrl ? await this.access.launches() : undefined;
    const share = {
      version: 1 as const,
      installed: [] as unknown[],
      omitted,
      addresses,
      ...(launches && dashboardUrl ? { privateAccess: { version: 1, dashboardUrl, apps: {} as Record<string, unknown> } } : {}),
    };
    let size = Buffer.byteLength(JSON.stringify(share));
    for (const entry of installed) {
      const route = launches?.apps[entry.info.urn];
      size += Buffer.byteLength(JSON.stringify([entry, entry.info.urn, route]));
      if (size > listLimit) {
        share.omitted += installed.length - share.installed.length;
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
        const inventory = saved instanceof type.errors ? undefined : readInventory(saved.inventory);
        return saved instanceof type.errors || !inventory ? undefined : { ...saved, inventory };
      },
      (error) => {
        if (!isMissing(error)) this.logger.warn('The saved app list of the admin server could not be read. The next one replaces it.', error);
        return undefined;
      },
    );
    return this.received.catch(() => undefined);
  }

  /** The time is saved as well, so that a restart does not make an old list look current. */
  private async keep(next: Saved) {
    this.received = Promise.resolve(next);
    const file = this.file();
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writePrivateFile(file, `${JSON.stringify(next)}\n`).catch((error) =>
      this.logger.warn('The app list of the admin server could not be saved. It is kept until this server restarts.', error),
    );
  }

  /** The admin server asks whether its list is still known here. */
  async offer(hash: unknown, pairing: string) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new BadRequestException('Check the offered app list.');
    const last = await this.load();
    if (last?.pairing !== pairing || last.hash !== hash) return { wanted: true };
    await this.keep({ ...last, at: Date.now() });
    return { wanted: false };
  }

  /** A member takes over the list of its admin server. */
  async receive(value: unknown, pairing: string) {
    const inventory = readInventory(value);
    if (!isRecord(value) || value.version !== 1 || !inventory) throw new BadRequestException('Check the shared app list.');
    await this.keep({
      version: 1,
      pairing,
      at: Date.now(),
      hash: sha256Hex(JSON.stringify(value)),
      inventory,
      ...(isRecord(value.privateAccess) ? { privateAccess: value.privateAccess } : {}),
    });
    return { received: true };
  }

  private async current(state: ClusterState) {
    if (state.role !== 'member' || !state.admin) return undefined;
    const saved = await this.load();
    return saved?.pairing === pairingId(state.admin.id, state.id, state.admin.secret) ? saved : undefined;
  }

  private async forgetEnded(state: ClusterState) {
    const current = new Set(state.peers.map((peer) => pairingId(state.id, peer.id, peer.secret)));
    for (const pairing of this.seen.keys()) if (!current.has(pairing)) this.seen.delete(pairing);
    const saved = await this.load();
    if (!saved || (await this.current(state)) || (await this.load()) !== saved) return;
    this.received = Promise.resolve(undefined);
    await fs.rm(this.file(), { force: true });
  }

  /** Whether the admin server lets this one open its apps. An older Orbis never does. */
  async offered(viewer?: Viewer) {
    return maySeeAdminApps(viewer) && Boolean(await this.current(await this.state.read()));
  }

  /** The private addresses of the admin server's apps, as that server gave them. */
  async privateAccess(state: ClusterState) {
    return (await this.current(state))?.privateAccess;
  }

  /** The apps of a paired server. While it is away, the last known ones, with the time of the last contact. */
  async read(id: string, viewer?: Viewer): Promise<Inventory> {
    const state = await this.state.read();
    if (!inCharge(state) && id === state.admin?.id) {
      if (!maySeeAdminApps(viewer)) throw new ForbiddenException(`Sign in to see the apps of ${state.admin.name}.`);
      const saved = await this.current(state);
      if (!saved) throw new ServiceUnavailableException(`${state.admin.name} has not sent its apps yet. They appear here by themselves.`);
      const { actions: _, ...inventory } = saved.inventory;
      return Math.abs(Date.now() - saved.at) > silence ? { ...inventory, offline: { since: saved.at, quietFor: Date.now() - saved.at } } : inventory;
    }
    if (!inCharge(state)) throw new ForbiddenException('Only the cluster admin server can control paired hosts.');
    const pairing = this.pairing(state, id);
    try {
      const answer = await this.state.send(id, { action: 'read', resource: 'apps', params: {} }, pairing);
      const inventory = readInventory(answer);
      if (!inventory) throw new BadGatewayException('The paired server sent an app list that cannot be read. Update Orbis on it, then try again.');
      if (this.pairing(await this.state.read(), id) !== pairing) throw new NotFoundException('The pairing with this server changed.');
      this.seen.set(pairing, { at: Date.now(), inventory });
      this.quiet.delete(pairing);
      return inventory;
    } catch (error) {
      const away = error instanceof ClusterNotCarriedOutException ? error.kind === 'unreachable' : error instanceof ServiceUnavailableException;
      if (!away || this.pairing(await this.state.read(), id) !== pairing) throw error;
      const last = this.seen.get(pairing);
      const since = this.quiet.get(pairing) ?? Date.now();
      this.quiet.set(pairing, since);
      return {
        ...(last?.inventory ?? { installed: [], addresses: {} }),
        actions: [],
        offline: {
          ...(last && { since: last.at }),
          quietFor: Date.now() - since,
          ...(error instanceof ClusterSuspendedException && { suspended: true }),
        },
      };
    }
  }

  private pairing(state: ClusterState, id: string) {
    const peer = state.peers.find((entry) => entry.id === id);
    if (!peer) throw new NotFoundException('Paired server not found.');
    return pairingId(state.id, id, peer.secret);
  }
}
