import { createHmac, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  UnauthorizedException,
} from '@nestjs/common';
import type { ClusterPairingRequest as View, ClusterPairingRequests } from '@runtipi/common/schemas/cluster';
import { AuthService } from '../auth/auth.service';
import { UserRepository } from '../user/user.repository';
import { acceptOffer, type Channel, ephemeral, offer, openOffer } from '../host-transfer/transfer-channel';
import { requestFields, requestId, requestSecret, requestTerminal } from '../host-transfer/receiver-request.types';
import { transferLimits } from '../host-transfer/transfer-transport';
import { ClusterStateService, acceptNonce, clusterName, type ClusterState } from './cluster-state.service';
import { clusterOrigin, post, privateAddress, outdated } from './cluster-transport';
import { inbound, outbound } from './cluster-wire';
import { pairingId } from './cluster-certificate';

const recoveryPath = '/api/cluster/pairing/peer/recover';
const recoveryKey = (seed: string, id: string) => createHmac('sha256', seed).update(id).digest('hex');
type Identity = { id: string; name: string; url: string };
type Job = { view: View; local: Identity; remote: Identity; channel: Channel; committing?: boolean };
type Incoming = {
  address: string;
  commit: string;
  expiresAt: number;
  pending?: ReturnType<typeof ephemeral>;
  job?: Job;
  owner?: number;
  key?: string;
};
type Outgoing = Job & { owner: number; target: string; timer?: NodeJS.Timeout; polling?: boolean };
type Control = 'status' | 'confirm' | 'cancel';
const missing = () => new NotFoundException('Pairing request expired or unavailable.');
const invalid = () => new BadRequestException('Pairing could not be verified. Start again.');
const busy = () => new ConflictException('Finish or cancel the existing pairing request first.');
const waiting = 'Compare the six digits on both servers. Approve only if they match.';
const messages = {
  'awaiting-approval': waiting,
  approved: 'Waiting for the other server.',
  complete: 'Servers paired.',
  rejected: 'Pairing refused.',
  cancelled: 'Pairing cancelled.',
  expired: 'Pairing expired. Start again.',
  failed: 'Pairing was not confirmed. Check both servers.',
};
function update(job: Job, status: View['status']) {
  job.view.status = status;
  job.view.message = messages[status];
}
function identity(input: unknown): Identity {
  const { id, name, url } = requestFields(input, ['id', 'name', 'url'], 4096);
  if (!requestId(id) || typeof url !== 'string' || clusterOrigin(url).origin !== url) throw invalid();
  return { id, name: clusterName(name), url };
}
function view(id: string, remote: Identity, clusterName: string, channel: Channel, expiresAt: number): View {
  return { id, name: remote.name, url: remote.url, clusterName, digits: channel.digits, expiresAt, status: 'awaiting-approval', message: waiting };
}
function check(job: Job | undefined): asserts job is Job {
  if (!job || job.committing || Date.now() >= job.view.expiresAt || requestTerminal.has(job.view.status)) throw missing();
}

@Injectable()
export class ClusterPairingService implements OnApplicationBootstrap, OnModuleDestroy {
  private retry?: NodeJS.Timeout;
  private incoming = new Map<string, Incoming>();
  private outgoing = new Map<string, Outgoing>();
  private creating = false;
  private stop = new AbortController();
  constructor(
    private readonly state: ClusterStateService,
    private readonly auth: AuthService,
    private readonly users: UserRepository,
  ) {}

  private local(state: ClusterState): Identity {
    return { id: state.id, name: state.serverName, url: this.state.address(state) };
  }

  private admin(state: ClusterState, url: string, remote?: Identity) {
    if (state.role !== 'admin') throw new ForbiddenException('Create a cluster on the main server first.');
    if (state.peers.length >= 12) throw new ConflictException('A cluster supports up to 12 paired servers.');
    if (state.id === remote?.id || state.peers.some((p) => p.url === url || p.id === remote?.id || p.url === remote?.url))
      throw new ConflictException('This server is already paired.');
  }

  async owner(userId: number) {
    if (!Number.isSafeInteger(userId) || userId < 1 || this.stop.signal.aborted || (await this.users.getFirstOperator())?.id !== userId)
      throw new ForbiddenException('Only the owner can pair servers.');
    return userId;
  }

  private clean() {
    const now = Date.now();
    for (const [id, entry] of this.incoming) {
      if (entry.expiresAt > now || entry.job?.committing) continue;
      entry.pending = undefined;
      entry.job?.channel.destroy();
      if (entry.job && !requestTerminal.has(entry.job.view.status)) update(entry.job, 'expired');
      if (now >= entry.expiresAt + transferLimits.pendingMs || !entry.job) this.incoming.delete(id);
    }
    for (const [id, job] of this.outgoing) {
      if (job.view.expiresAt > now || job.committing) continue;
      clearTimeout(job.timer);
      job.channel.destroy();
      if (!requestTerminal.has(job.view.status)) update(job, 'expired');
      if (now >= job.view.expiresAt + transferLimits.pendingMs) this.outgoing.delete(id);
    }
  }

  list(owner: number): ClusterPairingRequests {
    this.clean();
    return {
      version: 2,
      incoming: [...this.incoming.values()].flatMap(({ job, owner: actor }) => (job && (!actor || actor === owner) ? [{ ...job.view }] : [])),
      outgoing: [...this.outgoing.values()].filter((job) => job.owner === owner).map((job) => ({ ...job.view })),
    };
  }

  async request(raw: unknown, address: string) {
    const { version, commit } = requestFields(raw, ['version', 'commit']);
    if (!privateAddress(address) || version !== 2 || !requestSecret(commit)) throw invalid();
    const state = await this.state.read();
    if (state.role !== 'standalone') throw new ConflictException('This server already belongs to a cluster.');
    this.clean();
    const entries = [...this.incoming.values()];
    const active = entries.filter((e) => !e.job || !requestTerminal.has(e.job.view.status));
    if (
      this.stop.signal.aborted ||
      entries.length >= transferLimits.jobs ||
      active.length >= transferLimits.offers ||
      entries.some((e) => e.commit === commit) ||
      active.some((e) => e.address === address)
    )
      throw busy();
    const { pending, reply } = offer('cluster');
    this.incoming.set(reply.id, { address, commit, pending, expiresAt: Date.now() + transferLimits.pendingMs });
    return reply;
  }

  private entry(id: unknown, address: string) {
    this.clean();
    const entry = requestId(id) && this.incoming.get(id);
    if (!entry || entry.address !== address || entry.expiresAt <= Date.now()) throw missing();
    return entry;
  }

  async reveal(raw: unknown, address: string) {
    const { id } = requestFields(raw, ['id', 'key', 'opening', 'proof'], 8192);
    const state = await this.state.read();
    if (state.role !== 'standalone' || !requestId(id)) throw missing();
    const entry = this.entry(id, address);
    const { channel, seq, payload } = openOffer(entry, raw, 'pair');
    const proposal = requestFields(payload, ['server', 'clusterName', 'name'], 4096);
    const remote = identity(proposal.server);
    if (remote.id === state.id) throw invalid();
    const local = { ...this.local(state), name: clusterName(proposal.name, state.serverName) };
    entry.job = { local, remote, channel, view: view(id, remote, clusterName(proposal.clusterName), channel, entry.expiresAt) };
    return channel.reply(seq, { server: local });
  }

  async decide(id: string, owner: number, raw: unknown, approve: boolean) {
    const { password, totpCode, digits } = requestFields(raw, approve ? ['password', 'totpCode', 'digits'] : ['password', 'totpCode'], 8192);
    const entry = this.incoming.get(id);
    const job = entry?.job;
    check(job);
    if (!entry || job.view.status !== 'awaiting-approval' || entry.owner) throw missing();
    if (approve && digits !== job.view.digits) throw new BadRequestException('The digits do not match. Refuse this request.');
    if (
      typeof password !== 'string' ||
      !password ||
      password.length > 1024 ||
      (totpCode !== undefined && (typeof totpCode !== 'string' || !/^\d{6}$/.test(totpCode)))
    )
      throw new BadRequestException('Enter your password and authentication code if enabled.');
    entry.owner = owner;
    try {
      const user = await this.auth.verifySensitiveAction(owner, password, totpCode);
      if (!user.operator) throw new UnauthorizedException();
      await this.owner(owner);
      if (approve) {
        entry.key = await this.state.transaction((state) => {
          state.pairingKey ??= randomBytes(32).toString('hex');
          return recoveryKey(state.pairingKey, id);
        });
      }
      check(job);
      update(job, approve ? 'approved' : 'rejected');
      return { ...job.view };
    } catch (error) {
      entry.owner = undefined;
      if (error instanceof HttpException && [404, 429].includes(error.getStatus())) throw error;
      throw new UnauthorizedException('Check your password and authentication code.');
    }
  }

  async control(action: Control, raw: unknown, address: string) {
    const input = requestFields(raw, ['id', 'seq', 'data']);
    const entry = this.entry(input.id, address);
    const job = entry.job;
    if (!job || job.committing) throw missing();
    const { seq, offset } = job.channel.accept(input, action);
    if (offset) throw invalid();
    if (action === 'cancel' && !requestTerminal.has(job.view.status)) update(job, 'cancelled');
    if (action === 'confirm' && job.view.status === 'approved' && entry.owner) {
      job.committing = true;
      try {
        await this.owner(entry.owner);
        await this.state.transaction((state) => {
          if (this.stop.signal.aborted || state.id !== job.local.id || state.role !== 'standalone' || entry.expiresAt <= Date.now()) throw missing();
          const secret = job.channel.pairingSecret();
          state.name = job.view.clusterName;
          state.serverName = job.local.name;
          state.role = 'member';
          state.admin = { id: job.remote.id, name: job.remote.name, secret };
          state.peers = [{ ...job.remote, secret, insecureLan: false }];
          state.nonces = [];
          delete state.invite;
          delete state.group;
          delete state.access;
          delete state.received;
        });
        update(job, 'complete');
      } catch {
        update(job, 'failed');
      } finally {
        job.committing = false;
      }
    }
    return job.channel.reply(seq, { status: job.view.status, key: job.view.status === 'approved' ? entry.key : undefined });
  }

  async recover(raw: unknown, address: string) {
    const { id, packet } = requestFields(raw, ['id', 'packet'], 8192);
    if (!privateAddress(address) || !requestId(id)) throw invalid();
    return this.state.transaction((state) => {
      if (!state.pairingKey) throw missing();
      const query = inbound(recoveryPath, packet, state.id, recoveryKey(state.pairingKey, id));
      this.clean();
      const job = this.incoming.get(id)?.job;
      if (job?.committing) throw busy();
      acceptNonce(state, query.nonce);
      if (job?.view.status === 'approved') update(job, 'failed');
      const complete = state.admin?.id === query.from && pairingId(query.from, state.id, state.admin.secret) === query.body.pairing;
      return query.respond(this.state.address(state), async () => (complete ? 'complete' : 'failed'));
    });
  }

  async create(owner: number, raw: unknown) {
    const input = requestFields(raw, ['url', 'name', 'confirmRequest'], 4096);
    if (input.confirmRequest !== true) throw new BadRequestException('Confirm the pairing request.');
    const target = clusterOrigin(input.url).origin;
    const name = input.name === undefined ? undefined : clusterName(input.name);
    this.clean();
    if (this.creating || this.outgoing.size >= transferLimits.jobs || [...this.outgoing.values()].some((e) => !requestTerminal.has(e.view.status)))
      throw busy();
    this.creating = true;
    let channel: Channel | undefined;
    try {
      const state = await this.state.read();
      if (state.confirming) throw new ConflictException('Waiting for the other server to confirm pairing.');
      this.admin(state, target);
      const local = this.local(state);
      const pair = ephemeral('cluster');
      const response = await post(
        target,
        '/api/cluster/pairing/peer/request',
        { version: 2, commit: pair.commit },
        undefined,
        false,
        this.stop.signal,
      );
      const accepted = acceptOffer(pair, response, { server: local, clusterName: state.name, name });
      const { id, reveal } = accepted;
      channel = accepted.channel;
      if (this.outgoing.has(id)) throw invalid();
      const reply = await post(target, '/api/cluster/pairing/peer/reveal', reveal, undefined, false, this.stop.signal);
      const remote = identity(requestFields(channel.read(reply, reveal.proof.seq, false), ['server'], 4096).server);
      this.admin(state, target, remote);
      this.stop.signal.throwIfAborted();
      const job: Outgoing = {
        owner,
        local,
        remote,
        channel,
        target,
        view: view(id, remote, state.name, channel, Date.now() + transferLimits.pendingMs),
      };
      this.outgoing.set(id, job);
      this.schedule(job);
      return { ...job.view };
    } catch (error) {
      channel?.destroy();
      if (error instanceof HttpException) throw error;
      throw new ConflictException(outdated);
    } finally {
      this.creating = false;
    }
  }

  private schedule(job: Outgoing) {
    job.timer = setTimeout(() => void this.poll(job), 3000).unref();
  }

  private async send(job: Outgoing, action: Control) {
    const input = job.channel.request(job.view.id, action);
    const result = await post(job.target, `/api/cluster/pairing/peer/${action}`, input, undefined, false, this.stop.signal);
    const { status, key } = requestFields(job.channel.read(result, input.seq, false), ['status', 'key']);
    if (typeof status !== 'string' || !Object.hasOwn(messages, status)) throw invalid();
    return { status: status as View['status'], key };
  }

  private validate(job: Outgoing, state: ClusterState) {
    this.admin(state, job.target, job.remote);
    if (this.stop.signal.aborted || state.id !== job.local.id || state.name !== job.view.clusterName || state.serverName !== job.local.name)
      throw missing();
  }

  private async finish(id: string, status: View['status']) {
    await this.state.transaction((state) => {
      const pending = state.confirming;
      if (this.stop.signal.aborted || !pending || pending.id !== id) throw missing();
      if (status === 'complete') {
        this.admin(state, pending.target, pending.peer);
        state.peers.push(pending.peer);
      }
      delete state.confirming;
    });
    const job = this.outgoing.get(id);
    if (job) {
      job.committing = false;
      update(job, status);
    }
  }

  onApplicationBootstrap() {
    void this.resume();
  }

  private retryLater() {
    if (!this.stop.signal.aborted) this.retry = setTimeout(() => void this.resume(), 3000).unref();
  }

  private async resume() {
    try {
      const state = await this.state.read();
      const pending = state.confirming;
      if (!pending || this.stop.signal.aborted) return;
      const { id, key, target, peer } = pending;
      const pairing = pairingId(state.id, peer.id, peer.secret);
      const query = outbound(recoveryPath, state.id, peer.id, key, 1, this.state.address(state), { pairing });
      const result = await post(target, recoveryPath, { id, packet: query.packet }, undefined, false, this.stop.signal);
      const { status, answer } = query.read(result);
      if (status !== 200 || (answer !== 'complete' && answer !== 'failed')) throw invalid();
      await this.finish(id, answer);
    } catch {
      this.retryLater();
    }
  }

  private async poll(job: Outgoing) {
    if (job.polling || requestTerminal.has(job.view.status) || this.stop.signal.aborted) return;
    clearTimeout(job.timer);
    job.polling = true;
    let saved = false;
    try {
      this.clean();
      check(job);
      const { status, key } = await this.send(job, 'status');
      if (requestTerminal.has(job.view.status) || this.stop.signal.aborted) return;
      check(job);
      job.view.message = messages[job.view.status];
      if (status === 'approved' && job.view.status === 'approved') {
        job.committing = true;
        if (!requestSecret(key)) throw new ConflictException(outdated);
        await this.owner(job.owner);
        await this.state.transaction((state) => {
          this.validate(job, state);
          if (state.confirming || Date.now() >= job.view.expiresAt) throw missing();
          const peer = { ...job.remote, secret: job.channel.pairingSecret(), insecureLan: false };
          state.confirming = { id: job.view.id, target: job.target, key, peer };
        });
        saved = true;
        const confirmed = await this.send(job, 'confirm');
        if (!requestTerminal.has(confirmed.status)) throw invalid();
        await this.finish(job.view.id, confirmed.status);
      } else if (status === 'complete') throw invalid();
      else if (requestTerminal.has(status)) update(job, status);
    } catch (error) {
      if (saved) this.retryLater();
      else if (job.committing && (error instanceof ForbiddenException || error instanceof ConflictException || error instanceof NotFoundException))
        return update(job, 'failed');
      if (!requestTerminal.has(job.view.status)) job.view.message = 'Connection lost. Retrying.';
    } finally {
      if (!saved) job.committing = false;
      job.polling = false;
      if (job.committing || requestTerminal.has(job.view.status) || this.stop.signal.aborted) job.channel.destroy();
      else this.schedule(job);
    }
  }

  async approve(id: string, owner: number, raw: unknown) {
    const { digits } = requestFields(raw, ['digits']);
    const job = this.outgoing.get(id);
    check(job);
    if (job.owner !== owner || job.view.status !== 'awaiting-approval') throw missing();
    if (digits !== job.view.digits) throw new BadRequestException('The digits do not match. Cancel this request.');
    update(job, 'approved');
    await this.poll(job);
    return { ...job.view };
  }

  async cancel(id: string, owner: number, incoming: boolean) {
    const outgoing = incoming ? undefined : this.outgoing.get(id);
    const job = incoming ? this.incoming.get(id)?.job : outgoing;
    check(job);
    if (outgoing && outgoing.owner !== owner) throw missing();
    update(job, 'cancelled');
    if (outgoing) {
      clearTimeout(outgoing.timer);
      await this.send(outgoing, 'cancel').catch(() => undefined);
      job.channel.destroy();
    }
    return { ...job.view };
  }

  onModuleDestroy() {
    this.stop.abort();
    clearTimeout(this.retry);
    for (const entry of this.incoming.values()) entry.job?.channel.destroy();
    for (const job of this.outgoing.values()) {
      clearTimeout(job.timer);
      job.channel.destroy();
    }
    this.incoming.clear();
    this.outgoing.clear();
  }
}
