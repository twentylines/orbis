import { createHmac } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, type OnModuleDestroy } from '@nestjs/common';
import type { ClusterChange, ClusterGroup } from '@runtipi/common/schemas/cluster';
import { type } from 'arktype';
import { enterBackupMutation } from '@/common/backup-maintenance';
import { sameJson, SHA256 } from '@/common/values';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { UserRepository } from '../user/user.repository';
import { bindClusterCertificate, pairedClusterCertificate } from './cluster-certificate';
import { ClusterNotCarriedOutException, clusterOrigin } from './cluster-transport';
import {
  assistantFrom,
  clusterName,
  sourcePeer,
  ClusterStateService,
  type ClusterState,
  type ClusterPeer,
  groupOf,
  peerSchema,
} from './cluster-state.service';
import { accessSchema, groupSchema, newer, replicaSchema, separateSchema, type Replica } from './cluster-group.schema';
import { parseSync, syncId } from './cluster-sync.schema';
import { ClusterSyncService } from './cluster-sync.service';

const changeSchema = type({ '+': 'reject', arrangement: "'main' | 'equal'", 'mainId?': syncId, 'replaceLostMain?': syncId });
const helloSchema = type({ '+': 'reject', group: groupSchema, assistantFrom: accessSchema, version: 'string', protocol: '1', id: syncId });
const rosterSchema = peerSchema.array().atMostLength(12);
const hello = (state: ClusterState, from: string) => ({
  protocol: 1,
  id: state.id,
  version: process.env.ORBIS_VERSION || 'development',
  group: groupOf(state),
  assistantFrom: assistantFrom(state, from),
});
const changed = () => new ConflictException('The group changed. Refresh the paired servers and try again.');
const update = (peer: ClusterPeer) => new ConflictException(`Update Orbis on ${peer.name} first.`);

/** A managed server must not make itself the main one, so only the main server arranges the others. Equal servers trust each other. */
const mayArrange = (state: ClusterState, id: string) => {
  const { arrangement, mainId } = groupOf(state);
  return arrangement === 'equal' || mainId === id;
};

function install(state: ClusterState, group: ClusterGroup, from: string) {
  if (!newer(group, groupOf(state)) || !mayArrange(state, from)) return;
  const main = state.peers.find((p) => p.id === group.mainId);
  if (!main && group.mainId !== state.id) throw changed();
  if (main) {
    state.role = 'member';
    state.admin = { id: main.id, name: main.name, secret: main.secret };
  } else {
    state.role = 'admin';
    delete state.admin;
  }
  state.group = group;
  delete state.replica;
}

@Injectable()
export class ClusterGroupService implements OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private retry = new Map<string, { at: number; delay: number }>();
  constructor(
    private readonly state: ClusterStateService,
    private readonly users: UserRepository,
    private readonly sync: ClusterSyncService,
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.tick(), 15000);
    this.timer.unref();
    void this.tick();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async owner(userId: number) {
    if ((await this.users.getFirstOperator())?.id !== userId) throw new ForbiddenException('Only the owner can change these settings.');
  }

  async access(userId: number, id: string, raw: unknown) {
    await this.owner(userId);
    const value = parseSync(accessSchema, raw);
    await this.state.transaction((state) => {
      if (state.admin?.id !== id && !state.peers.some((p) => p.id === id)) throw new NotFoundException('Paired server not found.');
      state.access = [...(state.access ?? []).filter((item) => item.id !== id), { id, assistantFrom: value }];
    });
    return { assistantFrom: value };
  }

  /** Chooses what this server keeps for itself. What it shares again, it takes over from the others. */
  async separate(userId: number, raw: unknown) {
    await this.owner(userId);
    const separate = [...new Set(parseSync(separateSchema, raw))];
    await this.state.transaction((state) => {
      if (groupOf(state).arrangement !== 'equal') throw new ConflictException('Only equal servers share their settings.');
      state.separate = separate;
    });
    this.retry.clear();
    void this.tick();
    return { separate };
  }

  async address(userId: number, body: Record<string, unknown>) {
    await this.owner(userId);
    if (!body || Object.keys(body).some((field) => field !== 'url')) throw new BadRequestException('Provide only the server address.');
    const url = clusterOrigin(body.url).origin;
    await this.state.transaction((state) => {
      state.address = { url };
    });
    this.retry.clear();
    return { url };
  }

  private roster(state: ClusterState, peer: ClusterPeer) {
    const url = this.state.address(state, peer.url);
    const own = {
      id: state.id,
      name: state.serverName,
      secret: peer.secret,
      url,
      insecureLan: false,
      tls: state.address?.certificate ? bindClusterCertificate(state.address.certificate, peer.id, state.id, url, peer.secret) : undefined,
    };
    return [
      own,
      ...state.peers
        .filter((other) => other.id !== peer.id)
        .map((other) => {
          const [first, second] = peer.id < other.id ? [peer, other] : [other, peer];
          const secret = createHmac('sha256', first.secret)
            .update(JSON.stringify(['orbis.peer', state.id, first.id, second.id, second.secret]))
            .digest('hex');
          const cert = pairedClusterCertificate(state.id, other);
          return {
            id: other.id,
            name: other.name,
            url: other.url,
            insecureLan: false,
            secret,
            tls: cert ? bindClusterCertificate(cert, peer.id, other.id, other.url, secret) : undefined,
          };
        }),
    ];
  }

  private async contact(state: ClusterState, peer: ClusterPeer, prepare?: ClusterGroup) {
    const group = groupOf(state);
    const roster = state.role === 'admin' ? this.roster(state, peer) : undefined;
    try {
      const members = prepare ? [state.id, ...state.peers.map((p) => p.id)].sort() : undefined;
      const result = await this.state.exchange(peer, { action: 'group', op: prepare ? 'prepare' : 'hello', group, prepare, roster, members });
      const answer = helloSchema(result);
      if (answer instanceof type.errors || answer.id !== peer.id) throw update(peer);
      return answer;
    } catch (error) {
      if (error instanceof ClusterNotCarriedOutException) {
        if (error.kind === 'unreachable') return null;
        if (error.detail === changed().message) throw changed();
        throw update(peer);
      }
      throw error;
    }
  }

  async change(userId: number, raw: ClusterChange) {
    await this.owner(userId);
    const body = parseSync(changeSchema, raw);
    const state = await this.state.read();
    const before = groupOf(state);
    if (state.role === 'standalone') throw new ConflictException('Pair a server first.');
    if (!mayArrange(state, state.id)) throw new ForbiddenException(`Change this on ${state.admin?.name ?? 'the main server'}.`);
    if (!state.peers.length)
      throw new ConflictException(`Wait for ${state.admin?.name ?? 'the main server'} to share the paired addresses or update Orbis there.`);
    if (before.arrangement === body.arrangement && before.mainId === (body.mainId ?? before.mainId) && !body.replaceLostMain) return before;
    const group = { counter: before.counter + 1, author: state.id, mainId: body.mainId ?? before.mainId, arrangement: body.arrangement };
    if (group.mainId !== state.id && !state.peers.some((p) => p.id === group.mainId)) throw new BadRequestException('Choose a paired main server.');
    const ready = await Promise.all(
      state.peers.map(async (peer) => {
        const response = await this.contact(state, peer, group);
        if (!response) return null;
        if (!sameJson(response.group, before)) throw changed();
        return peer;
      }),
    );
    const here = (id: string) => id === state.id || ready.some((p) => p?.id === id);
    if (!here(group.mainId) && group.mainId !== before.mainId) throw new ConflictException('The new main server must be online.');
    if (before.mainId !== group.mainId && !here(before.mainId) && body.replaceLostMain !== before.mainId)
      throw new ConflictException(
        'The main server is offline. Replacing it can leave two main servers until it reconnects. Confirm its id to continue.',
      );
    if (body.replaceLostMain && (here(before.mainId) || before.mainId === group.mainId || body.replaceLostMain !== before.mainId)) throw changed();
    const coordinator = ready.find((peer) => peer?.id === before.mainId);
    if (coordinator) {
      const result = await this.state
        .exchange(coordinator, { action: 'group', op: 'decide', before, group })
        .catch(() => this.state.exchange(coordinator, { action: 'group', op: 'info' }).catch(() => null));
      const receipt = helloSchema(result);
      if (receipt instanceof type.errors) throw new ConflictException('The main server could not confirm the change. Refresh before trying again.');
      if (!sameJson(receipt.group, group)) throw changed();
    }
    await this.state.transaction((current) => {
      if (sameJson(groupOf(current), group)) return;
      if (!sameJson(groupOf(current), before) || !sameJson(current.peers, state.peers)) throw changed();
      install(current, group, state.id);
    });
    await Promise.all(
      ready.map(async (peer) => {
        if (peer && peer !== coordinator)
          await this.state.exchange(peer, { action: 'group', op: 'commit', group }).catch(() => this.retry.delete(peer.id));
      }),
    );
    return group;
  }

  async receive(from: string, pairing: string, body: Record<string, unknown>) {
    return this.state.transaction(async (state) => {
      sourcePeer(state, from, pairing);
      if (body.op === 'info') return hello(state, from);
      const current = groupOf(state);
      const group = parseSync(groupSchema, body.group);
      if (body.op === 'decide') {
        if (
          state.role !== 'admin' ||
          !mayArrange(state, from) ||
          group.author !== from ||
          group.counter !== current.counter + 1 ||
          !sameJson(body.before, current)
        )
          throw changed();
        install(state, group, from);
        return hello(state, from);
      }
      if (body.op === 'equal') {
        if (current.arrangement !== 'equal' || !sameJson(group, current)) throw changed();
        return this.sync.reconcile(state, parseSync(replicaSchema, body.replica));
      }
      if (!['hello', 'prepare', 'commit'].includes(String(body.op))) throw new BadRequestException();
      if (body.roster !== undefined && state.admin?.id === from && !newer(current, group)) {
        const roster = parseSync(rosterSchema, body.roster);
        if (!roster.some((p) => p.id === from && p.secret === state.admin?.secret) || new Set(roster.map((p) => p.id)).size !== roster.length)
          throw changed();
        for (const peer of roster) {
          if (
            peer.id === state.id ||
            !syncId.allows(peer.id) ||
            !SHA256.test(peer.secret) ||
            peer.insecureLan ||
            clusterOrigin(peer.url).origin !== peer.url ||
            clusterName(peer.name) !== peer.name
          )
            throw changed();
          pairedClusterCertificate(state.id, peer);
        }
        state.access = state.access?.filter((item) =>
          roster.some(
            (p) =>
              p.id === item.id &&
              (item.assistantFrom === 'nobody' || p.id === from || state.peers.some((old) => old.id === p.id && old.secret === p.secret)),
          ),
        );
        state.peers = roster;
      }
      if (body.op === 'prepare') {
        const proposal = parseSync(groupSchema, body.prepare);
        if (
          !sameJson([state.id, ...state.peers.map((p) => p.id)].sort(), body.members) ||
          !sameJson(current, group) ||
          !mayArrange(state, from) ||
          proposal.author !== from ||
          proposal.counter !== current.counter + 1 ||
          (proposal.mainId !== state.id && !state.peers.some((p) => p.id === proposal.mainId))
        )
          throw changed();
      } else install(state, group, from);
      return hello(state, from);
    });
  }

  tick() {
    if (this.pending) return this.pending;
    const release = enterBackupMutation('Paired settings');
    if (!release) return Promise.resolve();
    this.pending = this.round()
      .catch(() => this.logger.warn('Could not refresh paired settings. Retrying.'))
      .finally(() => {
        release();
        this.pending = undefined;
      });
    return this.pending;
  }

  private async round() {
    const state = await this.state.read();
    if (!state.peers.length || this.config.get('demoMode')) return;
    const group = groupOf(state);
    const replica =
      group.arrangement === 'equal'
        ? await this.state.transaction((current) => (sameJson(group, groupOf(current)) ? this.sync.reconcile(current, {}) : undefined))
        : undefined;
    await Promise.all(
      state.peers.map(async (peer) => {
        const retry = this.retry.get(peer.id);
        if (retry && retry.at > Date.now()) return;
        try {
          const result = await this.contact(state, peer);
          if (!result) throw new Error();
          const answer =
            replica && sameJson(result.group, group)
              ? await this.state.exchange<Replica>(peer, { action: 'group', op: 'equal', group, replica })
              : undefined;
          await this.state.transaction(async (current) => {
            if (!current.peers.some((p) => p.id === peer.id && p.secret === peer.secret)) return;
            install(current, result.group, peer.id);
            if (answer && sameJson(group, groupOf(current))) await this.sync.reconcile(current, parseSync(replicaSchema, answer));
          });
          this.retry.delete(peer.id);
        } catch {
          const delay = Math.min(300000, (retry?.delay ?? 15000) * 2);
          this.retry.set(peer.id, { at: Date.now() + delay, delay });
        }
      }),
    );
  }
}
