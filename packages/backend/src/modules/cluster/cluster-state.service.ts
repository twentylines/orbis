import { groupSchema, replicaSchema, accessSchema, separateSchema } from './cluster-group.schema';
import type { AssistantFrom, ClusterGroup, ClusterDescription, ClusterTailnetServer } from '@runtipi/common/schemas/cluster';
import { isMissing } from '@/common/read-private-file';
import { stopReason } from '@/common/restoration-status';
import { isRecord } from '@/common/values';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Subject } from 'rxjs';
import { type } from 'arktype';
import { ConfigurationService } from '@/core/config/configuration.service';
import {
  clusterOrigin,
  clusterRequest,
  ClusterNotCarriedOutException,
  ClusterSuspendedException,
  overTailnet,
  post,
  privateAddress,
} from './cluster-transport';
import { inbound, outbound, type PeerEndpoint, type PeerIdentity } from './cluster-wire';
import { clusterCertificateTrustSchema, pairedClusterCertificate, pairingId } from './cluster-certificate';
import { writePrivateFile } from '@/common/write-private-file';

export const peerSchema = type({
  '+': 'reject',
  id: 'string',
  name: 'string',
  url: 'string',
  secret: 'string',
  insecureLan: 'boolean',
  'tls?': clusterCertificateTrustSchema,
});
const stateSchema = type({
  version: '1',
  id: 'string',
  name: 'string',
  role: "'standalone'|'admin'|'member'",
  serverName: 'string',
  'group?': groupSchema,
  'address?': { url: 'string', 'certificate?': { pem: 'string', sha256: 'string' } },
  'access?': type({ id: 'string', assistantFrom: accessSchema }).array().atMostLength(12),
  'replica?': replicaSchema,
  'separate?': separateSchema,
  'rollout?': { id: 'string', tool: 'string', 'at?': 'number', 'task?': 'string', 'peer?': 'string', 'pairing?': 'string' },
  'receipts?': type({ pairing: 'string', id: 'string', task: 'string', tool: 'string', 'app?': 'string' }).array().atMostLength(256),
  'admin?': { id: 'string', name: 'string', secret: 'string' },
  'pairingKey?': 'string',
  'pairingRequest?': 'string',
  'confirming?': type({
    id: 'string',
    target: 'string',
    key: 'string',
    peer: peerSchema,
    owner: 'number',
    digits: 'string',
    expiresAt: 'number',
    'cancelled?': 'boolean',
  })
    .array()
    .atMostLength(12),
  peers: peerSchema.array().atMostLength(12),
  'invite?': { hash: 'string', expiresAt: 'number', 'ownerId?': 'number', 'authVersion?': '2' },
  'sent?': 'number.integer >= 0',
  'received?': type({ pairing: 'string', seq: 'number.integer >= 1' }).array(),
  nonces: type({ value: 'string', expiresAt: 'number' }).array(),
});
export type ClusterState = typeof stateSchema.infer;
export type ClusterPeer = typeof peerSchema.infer;
export type Confirmation = NonNullable<ClusterState['confirming']>[number];

export function clearMembership(state: ClusterState) {
  delete state.confirming;
  delete state.pairingRequest;
  state.role = 'standalone';
  state.peers = [];
  delete state.group;
  delete state.replica;
  delete state.separate;
  delete state.receipts;
  delete state.rollout;
  delete state.access;
  delete state.admin;
  delete state.invite;
  state.nonces = [];
  delete state.received;
}

export function clusterName(value: unknown, fallback?: string): string {
  if (value === undefined && fallback) return fallback;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 64 || /\p{Cc}/u.test(value)) {
    throw new BadRequestException('Use a name between 1 and 64 characters.');
  }
  return value.trim();
}

export function sourcePeer(state: ClusterState, from: string, pairing: string) {
  const peer = state.admin?.id === from ? state.admin : state.peers.find((p) => p.id === from);
  if (!peer || pairingId(from, state.id, peer.secret) !== pairing) throw new ForbiddenException('Pairing changed.');
  return peer;
}

const goodbyePatience = 6000;
const detourTime = 5 * 60_000;
/** Nothing of the request arrived at that server, so another way may be tried. */
const astray = (error: unknown) =>
  error instanceof BadGatewayException ||
  (error instanceof ClusterNotCarriedOutException && error.kind === 'unreachable' && !(error instanceof ClusterSuspendedException));

/** Requests sent at the same moment arrive in any order. What was used already is known by its nonce. */
const inFlight = 256;
export function acceptNonce(state: ClusterState, nonce: string) {
  state.nonces = state.nonces.filter((entry) => entry.expiresAt > Date.now());
  if (state.nonces.length >= 512 || state.nonces.some((entry) => entry.value === nonce))
    throw new UnauthorizedException('Cluster request has already been used or rate limited.');
  state.nonces.push({ value: nonce, expiresAt: Date.now() + 120_000 });
}

export function groupOf(state: ClusterState): ClusterGroup {
  const mainId = state.admin?.id ?? state.id;
  return state.group ?? { arrangement: 'main', mainId, counter: 0, author: mainId };
}
export const inCharge = (state: ClusterState) => state.role === 'admin' || state.group?.arrangement === 'equal';
export function assistantFrom(state: ClusterState, id: string): AssistantFrom {
  return (
    state.access?.find((item) => item.id === id)?.assistantFrom ?? (state.admin?.id === id || state.group?.arrangement === 'equal' ? 'ask' : 'nobody')
  );
}

const membersOf = ({ role, group, admin, peers }: ClusterState) =>
  JSON.stringify([role, group?.arrangement, group?.mainId, admin?.id, peers.map(({ id }) => id)]);

@Injectable()
export class ClusterStateService {
  private readonly stop = new AbortController();
  private readonly commandAccess = new Map<string, { from: string; access: AssistantFrom; stop: AbortController }>();
  private sequence = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private cached: ClusterState | null = null;
  private readonly detours = new Map<string, { url: string; until: number }>();
  /** Set where Tailscale can be asked. */
  tailnet?: {
    own?: string;
    ready: () => Promise<void>;
    find: (id: string) => Promise<{ url: string } | undefined>;
    free: () => Promise<ClusterTailnetServer[]>;
    near: (id: string, lan: string | undefined) => Promise<boolean>;
  };
  /** A server came or went, or somebody else is in charge. */
  readonly members = new Subject<void>();
  constructor(private readonly config: ConfigurationService) {}

  private file() {
    return path.join(this.config.get('directories').dataDir, 'state', 'cluster.json');
  }

  private async load(): Promise<ClusterState> {
    try {
      const value = stateSchema(JSON.parse(await fs.readFile(this.file(), 'utf8')));
      if (value instanceof type.errors) throw new Error('Invalid cluster state. Restore the private cluster configuration.');
      return value;
    } catch (error) {
      if (!isMissing(error)) throw error;
      const settings = this.config.get('userSettings');
      return {
        version: 1,
        id: randomUUID(),
        name: 'My cluster',
        role: 'standalone',
        serverName: settings.localDomain || 'Local server',
        peers: [],
        nonces: [],
      };
    }
  }

  async transaction<T>(operation: (state: ClusterState) => Promise<T> | T): Promise<T> {
    const pending = this.queue.then(async () => {
      const state = structuredClone(this.cached ?? (await this.load()));
      const before = JSON.stringify(state);
      const result = await operation(state);
      if (this.cached && JSON.stringify(state) === before) return result;
      const file = this.file();
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writePrivateFile(file, `${JSON.stringify(state)}\n`);
      this.cached = structuredClone(state);
      for (const [pairing, grant] of this.commandAccess) {
        const source = state.admin?.id === grant.from ? state.admin : state.peers.find((p) => p.id === grant.from);
        const access = assistantFrom(state, grant.from);
        if (
          !source ||
          pairingId(grant.from, state.id, source.secret) !== pairing ||
          access === 'nobody' ||
          (grant.access === 'all' && access !== 'all')
        ) {
          this.commandAccess.delete(pairing);
          grant.stop.abort(new Error('Pairing or assistant permissions changed.'));
        } else grant.access = access;
      }
      if (membersOf(state) !== membersOf(JSON.parse(before))) this.members.next();
      return result;
    });
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  read() {
    return this.transaction((state) => structuredClone(state));
  }

  commandSignal(from: string, pairing: string, access: AssistantFrom) {
    return this.transaction((state) => {
      sourcePeer(state, from, pairing);
      if (assistantFrom(state, from) !== access || access === 'nobody') throw new ForbiddenException('Assistant permissions changed.');
      let grant = this.commandAccess.get(pairing);
      if (!grant) {
        grant = { from, access, stop: new AbortController() };
        this.commandAccess.set(pairing, grant);
      }
      return AbortSignal.any([this.stop.signal, grant.stop.signal]);
    });
  }

  assistant?: (from: string, pairing: string, body: Record<string, unknown>) => Promise<unknown>;

  async onModuleDestroy() {
    // Orbis is being reset or uninstalled from outside.
    if (stopReason(this.config.get('directories').dataDir) === 'unpair') await this.unpair().catch(() => undefined);
    this.stop.abort();
  }

  /** Where the other server reaches this one. A server on Tailscale may be anywhere, so it gets the address there. */
  address(state: ClusterState, other?: string) {
    const own = other && overTailnet(other) && this.tailnet?.own;
    if (own && !(state.address && overTailnet(state.address.url))) return own;
    if (state.address) return clusterOrigin(state.address.url).origin;
    const { internalIp, port } = this.config.get('userSettings');
    if (!privateAddress(internalIp)) throw new BadRequestException('Set this server’s private LAN address first.');
    return clusterOrigin(`http://${isIP(internalIp) === 6 ? `[${internalIp}]` : internalIp}:${port || 80}`).origin;
  }

  async exchange<T>(peer: ClusterPeer, body: object) {
    const state = await this.read();
    return this.send<T>(peer.id, body, pairingId(state.id, peer.id, peer.secret));
  }

  send<T>(id: string, body: object, pairing?: string) {
    return this.request<T>(id, '/api/cluster/peer', body, pairing);
  }

  /** The usual address first. While that leads nowhere, the one in the own Tailscale network. */
  private async reach<T>(peer: ClusterPeer, go: (origin: string, connecting?: number) => Promise<T>) {
    const known = this.detours.get(peer.id);
    if (known && known.until > Date.now() && known.url !== peer.url) {
      try {
        return await go(known.url);
      } catch (error) {
        if (!astray(error)) throw error;
        this.detours.delete(peer.id);
      }
    }
    try {
      const answer = await go(peer.url, known ? 3000 : this.tailnet?.own ? 6000 : undefined);
      this.detours.delete(peer.id);
      return answer;
    } catch (error) {
      if (!astray(error)) throw error;
      const other = await this.tailnet?.find(peer.id).catch(() => undefined);
      if (!other || other.url === peer.url) throw error;
      const answer = await go(other.url).catch((reason) => {
        throw astray(reason) ? error : reason;
      });
      this.detours.set(peer.id, { url: other.url, until: Date.now() + detourTime });
      return answer;
    }
  }

  async request<T>(id: string, path: PeerEndpoint, body: object, pairing?: string): Promise<T> {
    await this.tailnet?.ready();
    const { peer, channel, certificate, envelope } = await this.transaction((state) => {
      this.stop.signal.throwIfAborted();
      const direct = path === '/api/cluster/peer' && 'action' in body && ['group', 'assistant', 'goodbye'].includes(String(body.action));
      if (!inCharge(state) && !direct) throw new ForbiddenException('Only the cluster admin server can control paired hosts.');
      const peer = state.peers.find((entry) => entry.id === id);
      if (!peer || (pairing && pairing !== pairingId(state.id, id, peer.secret))) throw new NotFoundException('Paired server not found.');
      const certificate = pairedClusterCertificate(state.id, peer);
      const envelope = path === '/api/cluster/peer' ? { ...body, clusterName: state.name, adminName: state.serverName } : body;
      if (!this.sequence) this.sequence = Math.max(state.sent ?? 0, Date.now() * 1000);
      const seq = ++this.sequence;
      if (seq > (state.sent ?? 0)) state.sent = seq + 255;
      const channel = {
        from: state.id,
        pairing: pairingId(state.id, id, peer.secret),
        ...outbound(path, state.id, id, peer.secret, seq, this.address(state, peer.url), envelope),
      };
      return { peer, certificate, channel, envelope };
    });
    const learn = async (address: string) => {
      if (address === peer.url) return;
      await this.transaction((current) => {
        const target = current.peers.find((p) => p.id === id && p.url === peer.url && p.secret === peer.secret);
        if (target) this.learn(target, address);
      });
    };
    return this.reach(peer, (origin, connecting) =>
      clusterRequest<T>(origin, path, envelope, channel, learn, origin === peer.url ? certificate : undefined, this.stop.signal, connecting),
    );
  }

  /** Wakes the suspended Orbis of a paired server. */
  async wake(id: string) {
    const state = await this.read();
    if (!inCharge(state)) throw new ForbiddenException('Only the cluster admin server can control paired hosts.');
    const peer = state.peers.find((entry) => entry.id === id);
    if (!peer) throw new NotFoundException('Paired server not found.');
    const certificate = pairedClusterCertificate(state.id, peer);
    await this.reach(peer, (origin, connecting) =>
      post(origin, '/recovery/api/wake', {}, origin === peer.url ? certificate : undefined, undefined, this.stop.signal, connecting),
    );
    return { accepted: true };
  }

  private learn(peer: ClusterPeer, address: string) {
    const url = clusterOrigin(address);
    if (url.origin !== address) throw new BadRequestException('Invalid paired address.');
    if (peer.url !== address) {
      peer.url = address;
      peer.insecureLan = false;
      delete peer.tls;
    }
  }

  async receive(path: PeerEndpoint, raw: unknown, handle: (identity: PeerIdentity, body: Record<string, unknown>) => Promise<unknown>) {
    await this.tailnet?.ready();
    const { message, identity, address } = await this.transaction((state) => {
      const from = isRecord(raw) ? raw.from : undefined;
      const source = state.admin && state.admin.id === from ? state.admin : state.peers.find((p) => p.id === from);
      if (!source) throw new UnauthorizedException('Invalid encrypted cluster request.');
      const message = inbound(path, raw, state.id, source.secret);
      const pairing = pairingId(source.id, state.id, source.secret);
      const identity = { from: source.id, pairing };
      this.check(state, identity, message.body);
      const last = state.received?.find((item) => item.pairing === pairing);
      if (last && message.seq <= last.seq - inFlight) throw new UnauthorizedException('Cluster request has already been used or rate limited.');
      acceptNonce(state, message.nonce);
      const active = new Set([...state.peers, ...(state.admin ? [state.admin] : [])].map((p) => pairingId(p.id, state.id, p.secret)));
      state.received = [
        ...(state.received ?? []).filter((item) => item.pairing !== pairing && active.has(item.pairing)),
        { pairing, seq: Math.max(message.seq, last?.seq ?? 0) },
      ];
      let peer = state.peers.find((p) => p.id === from);
      if (!peer && state.admin && state.admin.id === from) {
        peer = { ...state.admin, url: '', insecureLan: false };
        state.peers.push(peer);
      }
      if (peer) this.learn(peer, message.address);
      return { message, identity, address: this.address(state, message.address) };
    });
    return message.respond(address, () => handle(identity, message.body));
  }

  private check(state: ClusterState, { from, pairing }: Partial<PeerIdentity>, body: object) {
    const action = isRecord(body) ? body.action : undefined;
    const expanded =
      action === 'group' ||
      action === 'assistant' ||
      action === 'goodbye' ||
      (state.group?.arrangement === 'equal' && (action === 'read' || action === 'command' || action === 'read-platform-apps'));
    const source = state.admin && state.admin.id === from ? state.admin : expanded ? state.peers.find((peer) => peer.id === from) : undefined;
    if (!source || pairing !== pairingId(source.id, state.id, source.secret)) throw new UnauthorizedException('Invalid cluster signature.');
    return { pairing, from: source.id };
  }

  authorize(identity: Partial<PeerIdentity>, body: object) {
    return this.transaction((state) => this.check(state, identity, body));
  }

  async describe(): Promise<ClusterDescription> {
    const state = await this.read();
    return {
      id: state.id,
      localId: state.id,
      arrangement: groupOf(state).arrangement,
      mainId: state.role === 'standalone' ? null : groupOf(state).mainId,
      ...(groupOf(state).arrangement === 'equal' && { separate: state.separate ?? [] }),
      address: state.address?.url,
      name: state.name,
      role: state.role,
      ...(state.admin
        ? {
            admin: {
              assistantFrom: assistantFrom(state, state.admin.id),
              id: state.admin.id,
              name: state.admin.name,
              pairing: pairingId(state.admin.id, state.id, state.admin.secret),
            },
          }
        : {}),
      servers: [
        { id: state.id, name: state.serverName, url: '', role: state.role === 'admin' ? 'admin' : 'member', local: true },
        ...state.peers.map(({ id, name, url, tls, secret }) => ({
          pairing: pairingId(state.id, id, secret),
          id,
          name,
          url,
          assistantFrom: assistantFrom(state, id),
          role: id === state.admin?.id ? ('admin' as const) : ('member' as const),
          local: false,
          ...(tls ? { certificateSha256: tls.sha256 } : {}),
        })),
      ],
    };
  }

  create(name: unknown, serverName?: unknown) {
    return this.transaction((state) => {
      if (state.role === 'member') throw new ConflictException('Leave this cluster before creating another.');
      state.name = clusterName(name);
      state.serverName = clusterName(serverName, state.serverName);
      state.role = 'admin';
      delete state.invite;
      return { created: true };
    });
  }

  /** The first setup names this server. Afterwards the main server does that. */
  nameServer(name: unknown) {
    return this.transaction((state) => {
      if (state.role !== 'standalone') throw new ConflictException('This server is paired already.');
      state.serverName = clusterName(name);
      return { name: state.serverName };
    });
  }

  leave() {
    return this.transaction((state) => {
      if (state.role === 'admin' && state.peers.length) throw new ConflictException('Remove paired servers before deleting this cluster.');
      clearMembership(state);
      return { left: true };
    });
  }

  forget(id: string) {
    return this.transaction((state) => {
      if (state.admin?.id === id) clearMembership(state);
      else {
        if (state.rollout?.peer === id) delete state.rollout;
        state.access = state.access?.filter((entry) => entry.id !== id);
        state.peers = state.peers.filter((entry) => entry.id !== id);
      }
      return { left: true };
    });
  }

  /** Tells the others and forgets them. One that does not answer in time keeps this server on its list, where it can be removed. */
  async unpair() {
    const { id, role, peers } = await this.read();
    const action = role === 'admin' ? 'leave' : 'goodbye';
    const told = Promise.allSettled(
      peers.filter(({ url }) => url).map((peer) => this.send(peer.id, { action }, pairingId(id, peer.id, peer.secret))),
    );
    await Promise.race([told, sleep(goodbyePatience, undefined, { ref: false })]);
    return this.transaction((state) => {
      clearMembership(state);
      return { left: true };
    });
  }
}
