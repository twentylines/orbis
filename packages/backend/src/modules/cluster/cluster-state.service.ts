import { groupSchema, replicaSchema, accessSchema } from './cluster-group.schema';
import type { AssistantFrom, ClusterGroup, ClusterDescription } from '@runtipi/common/schemas/cluster';
import { isMissing } from '@/common/read-private-file';
import { isRecord } from '@/common/values';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { type } from 'arktype';
import { ConfigurationService } from '@/core/config/configuration.service';
import {
  ANSWER_PROTOCOL,
  accountPairingCodeHash,
  clusterOrigin,
  clusterRequest,
  equalSecret,
  signedHeaders,
  verifyAnswer,
} from './cluster-transport';
import { clusterCertificateTrustSchema, pairedClusterCertificate, pairingId } from './cluster-certificate';
import { writePrivateFile } from '@/common/write-private-file';

export const peerSchema = type({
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
  'rollout?': { id: 'string', tool: 'string', 'task?': 'string', 'peer?': 'string', 'pairing?': 'string' },
  'receipts?': type({ pairing: 'string', id: 'string', task: 'string', tool: 'string', 'app?': 'string' }).array().atMostLength(256),
  'admin?': { id: 'string', name: 'string', secret: 'string' },
  peers: peerSchema.array().atMostLength(12),
  'invite?': { hash: 'string', expiresAt: 'number', 'ownerId?': 'number', 'authVersion?': '2' },
  nonces: type({ value: 'string', expiresAt: 'number' }).array(),
});
export type ClusterState = typeof stateSchema.infer;
export type ClusterPeer = typeof peerSchema.infer;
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

@Injectable()
export class ClusterStateService {
  private queue: Promise<unknown> = Promise.resolve();
  private cached: ClusterState | null = null;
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
      return result;
    });
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  read() {
    return this.transaction((state) => structuredClone(state));
  }

  assistant?: (from: string, pairing: string, body: Record<string, unknown>) => Promise<unknown>;

  async exchange<T>(peer: ClusterPeer, body: object) {
    if (!peer.url.startsWith('https:')) throw new ForbiddenException('Pair again over HTTPS first.');
    const state = await this.read();
    const reply = await this.ask(peer.id, body, pairingId(state.id, peer.id, peer.secret));
    if (!reply.signed) throw new BadGatewayException(`Update Orbis on ${peer.name} first.`);
    return reply.answer as T;
  }

  async send<T>(id: string, body: object, pairing?: string): Promise<T> {
    return (await this.request<T>(id, body, pairing)).answer;
  }

  /** Like `send`, but asks the paired server to sign its answer. An older Orbis answers without a signature. */
  async ask(id: string, body: object, pairing: string): Promise<{ answer: unknown; signed: boolean }> {
    const signedBody = { ...body, signed: true };
    const { answer, envelope, context, secure } = await this.request<unknown>(id, signedBody, pairing);
    if (!isRecord(answer) || answer.protocol !== ANSWER_PROTOCOL) {
      if (!secure) throw new BadGatewayException('The paired server sent an unsigned reply. Update Orbis there or pair again over HTTPS.');
      return { answer, signed: false };
    }
    const verified = verifyAnswer(ANSWER_PROTOCOL, answer, context, envelope);
    if (verified === null)
      throw new BadGatewayException('The answer of the paired server could not be verified. Check the connection, then try again.');
    return { answer: verified, signed: true };
  }

  private async request<T>(id: string, body: object, pairing?: string) {
    const state = await this.read();
    const direct = 'action' in body && (body.action === 'group' || body.action === 'assistant');
    if (!inCharge(state) && !direct) throw new ForbiddenException('Only the cluster admin server can control paired hosts.');
    const peer = state.peers.find((entry) => entry.id === id);
    if (!peer || (pairing && pairing !== pairingId(state.id, id, peer.secret))) throw new NotFoundException('Paired server not found.');
    if (direct && !peer.url.startsWith('https:')) throw new ForbiddenException('Pair over HTTPS first.');
    const envelope = { ...body, clusterName: state.name, adminName: state.serverName };
    const headers = signedHeaders(state.id, peer.secret, JSON.stringify(envelope));
    const answer = await clusterRequest<T>(
      peer.url,
      '/api/cluster/peer',
      envelope,
      headers,
      peer.insecureLan,
      pairedClusterCertificate(state.id, peer),
    );
    return {
      answer,
      envelope,
      secure: peer.url.startsWith('https:'),
      context: { adminId: state.id, memberId: id, nonce: headers['x-orbis-nonce'], secret: peer.secret },
    };
  }

  async describe(): Promise<ClusterDescription> {
    const state = await this.read();
    return {
      id: state.id,
      localId: state.id,
      arrangement: groupOf(state).arrangement,
      mainId: state.role === 'standalone' ? null : groupOf(state).mainId,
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

  invite(ownerId: number) {
    return this.transaction((state) => {
      if (state.role !== 'standalone') throw new ConflictException('This server already belongs to a cluster. Leave it before pairing.');
      if (!Number.isSafeInteger(ownerId) || ownerId <= 0) throw new BadRequestException('An operator account is required for pairing.');
      const code = randomBytes(12).toString('hex').toUpperCase();
      const expiresAt = Date.now() + 5 * 60_000;
      state.invite = { hash: accountPairingCodeHash(code), expiresAt, ownerId, authVersion: 2 };
      return { code, expiresAt: new Date(expiresAt).toISOString() };
    });
  }

  /** Tells to which pairing the request belongs, and what an answer to it is signed with. */
  async authorize(headers: Record<string, unknown>, body: object) {
    const context = await this.authorizeMembership(headers, body);
    return { pairing: pairingId(context.adminId, context.memberId, context.secret), context };
  }

  authorizeMembership(headers: Record<string, unknown>, body: object) {
    return this.transaction((state) => {
      const id = headers['x-orbis-server'];
      const action = isRecord(body) ? body.action : undefined;
      const expanded =
        action === 'group' ||
        action === 'assistant' ||
        (state.group?.arrangement === 'equal' && (action === 'read' || action === 'command' || action === 'read-platform-apps'));
      const source = state.admin && state.admin.id === id ? state.admin : expanded ? state.peers.find((peer) => peer.id === id) : undefined;
      const timestamp = headers['x-orbis-time'];
      const nonce = headers['x-orbis-nonce'];
      const signature = headers['x-orbis-signature'];
      if (
        !source ||
        typeof timestamp !== 'string' ||
        !/^\d{13}$/.test(timestamp) ||
        Math.abs(Date.now() - Number(timestamp)) > 60_000 ||
        typeof nonce !== 'string' ||
        !/^[a-f0-9]{48}$/.test(nonce) ||
        typeof signature !== 'string' ||
        !equalSecret(signature, signedHeaders(source.id, source.secret, JSON.stringify(body), timestamp, nonce)['x-orbis-signature'])
      )
        throw new UnauthorizedException('Invalid cluster signature.');
      state.nonces = state.nonces.filter((entry) => entry.expiresAt > Date.now());
      if (state.nonces.length >= 512 || state.nonces.some((entry) => entry.value === nonce))
        throw new UnauthorizedException('Cluster request has already been used or rate limited.');
      state.nonces.push({ value: nonce, expiresAt: Date.now() + 120_000 });
      return { memberId: state.id, adminId: source.id, secret: source.secret, nonce };
    });
  }

  leave() {
    return this.transaction((state) => {
      if (state.role === 'admin' && state.peers.length) throw new ConflictException('Remove paired servers before deleting this cluster.');
      state.role = 'standalone';
      state.peers = [];
      delete state.group;
      delete state.replica;
      delete state.receipts;
      delete state.rollout;
      delete state.access;
      delete state.admin;
      delete state.invite;
      state.nonces = [];
      return { left: true };
    });
  }

  validatePeerUrl(url: unknown, insecureLan: boolean) {
    return clusterOrigin(url, insecureLan).origin;
  }
}
