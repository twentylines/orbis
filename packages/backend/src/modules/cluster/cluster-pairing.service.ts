import { createHmac, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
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
import { isRecord } from '@/common/values';
import { UserRepository } from '../user/user.repository';
import { acceptOffer, type Channel, ephemeral, offer, openOffer } from '../host-transfer/transfer-channel';
import { requestFields, requestId, requestSecret, requestTerminal } from '../host-transfer/receiver-request.types';
import { transferLimits } from '../host-transfer/transfer-transport';
import { ClusterStateService, acceptNonce, clearMembership, clusterName, type ClusterState, type Confirmation } from './cluster-state.service';
import { clusterOrigin, overTailnet, post, privateAddress, outdated } from './cluster-transport';
import { inbound, outbound } from './cluster-wire';
import { pairingId } from './cluster-certificate';

const forgotten = 24 * 60 * 60_000;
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
type Restored = { owner: number; view: View; committing: true };
type Control = 'status' | 'confirm' | 'cancel';
type Refusal = 'password' | 'code' | 'wait';
const codeMissing = (error: unknown) => {
  const response = error instanceof HttpException ? error.getResponse() : undefined;
  return isRecord(response) && response.message === 'AUTH_ERROR_TOTP_INVALID_CODE';
};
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
function update(job: Pick<Job, 'view'>, status: View['status']) {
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
  private delay = 3000;
  private resuming = false;
  private incoming = new Map<string, Incoming>();
  private outgoing = new Map<string, Outgoing | Restored>();
  private creating = false;
  private stop = new AbortController();
  constructor(
    private readonly state: ClusterStateService,
    private readonly auth: AuthService,
    private readonly users: UserRepository,
  ) {}

  private local(state: ClusterState, other?: string): Identity {
    return { id: state.id, name: state.serverName, url: this.state.address(state, other) };
  }

  tailnet() {
    return this.state.tailnet?.free() ?? Promise.resolve([]);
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
      if (job.view.expiresAt > now) continue;
      if ('channel' in job) {
        clearTimeout(job.timer);
        job.channel.destroy();
      }
      if (!requestTerminal.has(job.view.status)) {
        update(job, 'expired');
        if (job.committing) job.view.message = 'The other server did not answer. If it comes back, pairing finishes by itself.';
      }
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
    await this.state.tailnet?.ready();
    const local = { ...this.local(state, remote.url), name: clusterName(proposal.name, state.serverName) };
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
      throw new UnauthorizedException('Check your password and authentication code.', { cause: error });
    }
  }

  /** The owner of this server typed its password on the other one. */
  async allow(raw: unknown, address: string) {
    if (!overTailnet(`http://${address}`)) throw missing();
    const input = requestFields(raw, ['id', 'seq', 'data'], 4096);
    const job = this.entry(input.id, address).job;
    check(job);
    const { seq, payload } = job.channel.accept(input, 'allow');
    const { password, totpCode } = requestFields(payload, ['password', 'totpCode'], 2048);
    const answer = (refused?: Refusal) => job.channel.reply(seq, { status: job.view.status, refused });
    const owner = await this.users.getFirstOperator();
    if (!owner) throw missing();
    try {
      await this.decide(job.view.id, owner.id, { password, totpCode, digits: job.view.digits }, true);
      return answer();
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() === 404) throw error;
      if (error.getStatus() === 429) return answer('wait');
      return answer(codeMissing(error.cause) ? 'code' : 'password');
    }
  }

  private join(state: ClusterState, job: Job) {
    if (this.stop.signal.aborted || state.id !== job.local.id || state.role !== 'standalone' || job.view.expiresAt <= Date.now()) throw missing();
    const secret = job.channel.pairingSecret();
    state.name = job.view.clusterName;
    state.serverName = job.local.name;
    state.role = 'member';
    state.pairingRequest = job.view.id;
    state.admin = { id: job.remote.id, name: job.remote.name, secret };
    state.peers = [{ ...job.remote, secret, insecureLan: false }];
    state.nonces = [];
    delete state.invite;
    delete state.group;
    delete state.access;
    delete state.received;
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
        await this.state.transaction((state) => this.join(state, job));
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
    const owner = this.incoming.get(id)?.owner;
    const allowed = owner !== undefined && (await this.owner(owner).catch(() => undefined)) === owner;
    return this.state.transaction((state) => {
      if (!state.pairingKey) throw missing();
      const query = inbound(recoveryPath, packet, state.id, recoveryKey(state.pairingKey, id));
      this.clean();
      const job = this.incoming.get(id)?.job;
      if (job?.committing) throw busy();
      const cancel = query.body.cancel === true;
      const approved =
        job?.view.status === 'approved' &&
        job.remote.id === query.from &&
        pairingId(query.from, state.id, job.channel.pairingSecret()) === query.body.pairing;
      // The confirmation got lost on its way, and both sides approved exactly this pairing.
      if (job && approved && allowed && !cancel && state.role === 'standalone') this.join(state, job);
      const complete =
        state.pairingRequest === id && state.admin?.id === query.from && pairingId(query.from, state.id, state.admin.secret) === query.body.pairing;
      if (complete && cancel) clearMembership(state);
      acceptNonce(state, query.nonce);
      if (job && complete && !cancel) update(job, 'complete');
      else if (job && (job.view.status === 'approved' || complete)) update(job, cancel ? 'cancelled' : 'failed');
      return query.respond(this.state.address(state, state.peers.find((peer) => peer.id === query.from)?.url), async () =>
        complete && !cancel ? 'complete' : 'failed',
      );
    });
  }

  async create(owner: number, raw: unknown) {
    const input = requestFields(raw, ['url', 'name', 'confirmRequest'], 4096);
    if (input.confirmRequest !== true) throw new BadRequestException('Confirm the pairing request.');
    const target = clusterOrigin(input.url).origin;
    const name = input.name === undefined ? undefined : clusterName(input.name);
    this.clean();
    if (this.creating || [...this.outgoing.values()].some((e) => !e.committing && !requestTerminal.has(e.view.status))) throw busy();
    if (this.outgoing.size >= transferLimits.jobs) {
      const oldest = [...this.outgoing.values()].find((job) => requestTerminal.has(job.view.status));
      if (!oldest) throw busy();
      this.outgoing.delete(oldest.view.id);
    }
    this.creating = true;
    let channel: Channel | undefined;
    try {
      const state = await this.state.read();
      this.admin(state, target);
      await this.state.tailnet?.ready();
      const found = overTailnet(target) ? (await this.tailnet()).find(({ url }) => url === target) : undefined;
      const local = this.local(state, found && (await this.state.tailnet?.near(found.id, found.lan)) ? found.lan : target);
      const pair = ephemeral('cluster');
      const response = await post(
        target,
        '/api/cluster/pairing/peer/request',
        { version: 2, commit: pair.commit },
        undefined,
        undefined,
        this.stop.signal,
      );
      const accepted = acceptOffer(pair, response, { server: local, clusterName: state.name, name });
      const { id, reveal } = accepted;
      channel = accepted.channel;
      if (this.outgoing.has(id) || state.confirming?.some((item) => item.id === id)) throw invalid();
      const reply = await post(target, '/api/cluster/pairing/peer/reveal', reveal, undefined, undefined, this.stop.signal);
      const remote = identity(requestFields(channel.read(reply, reveal.proof.seq, false), ['server'], 4096).server);
      this.admin(state, target, remote);
      if (found && found.id !== remote.id) throw invalid();
      this.stop.signal.throwIfAborted();
      const job: Outgoing = {
        owner,
        local,
        remote,
        channel,
        target,
        view: { ...view(id, remote, state.name, channel, Date.now() + transferLimits.pendingMs), ...(found ? { ask: 'password' as const } : {}) },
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
    const result = await post(job.target, `/api/cluster/pairing/peer/${action}`, input, undefined, undefined, this.stop.signal);
    const { status, key } = requestFields(job.channel.read(result, input.seq, false), ['status', 'key']);
    if (typeof status !== 'string' || !Object.hasOwn(messages, status)) throw invalid();
    return { status: status as View['status'], key };
  }

  private validate(job: Outgoing, state: ClusterState) {
    this.admin(state, job.target, job.remote);
    if (this.stop.signal.aborted || state.id !== job.local.id || state.name !== job.view.clusterName || state.serverName !== job.local.name)
      throw missing();
  }

  private end(id: string, status: View['status']) {
    const job = this.outgoing.get(id);
    if (job && !requestTerminal.has(job.view.status)) update(job, status);
  }

  private async finish(entry: Confirmation, status: View['status']) {
    const removed: string[] = [];
    const result = await this.state.transaction((state) => {
      const list = state.confirming;
      const pending = list?.find((item) => item.id === entry.id && item.key === entry.key);
      if (!list || !pending || this.stop.signal.aborted) return;
      if (status === 'complete') {
        if (pending.cancelled) return;
        if (!state.peers.some((peer) => peer.id === pending.peer.id && peer.secret === pending.peer.secret)) {
          try {
            this.admin(state, pending.target, pending.peer);
          } catch (error) {
            if (!(error instanceof ConflictException || error instanceof ForbiddenException)) throw error;
            pending.cancelled = true;
            return 'failed';
          }
          state.peers.push(pending.peer);
        }
        for (const older of list.slice(0, list.indexOf(pending))) {
          if (older.peer.id === entry.peer.id || older.target === entry.target) removed.push(older.id);
        }
      }
      state.confirming = list.filter((item) => item !== pending && !removed.includes(item.id));
      if (!state.confirming.length) delete state.confirming;
      return pending.cancelled ? 'cancelled' : status;
    });
    for (const id of removed) this.end(id, 'failed');
    if (result) this.end(entry.id, result);
    if (result === 'failed' && status === 'complete') this.retryLater();
  }

  async onApplicationBootstrap() {
    const state = await this.state.read().catch(() => undefined);
    if (!state) return this.retryLater();
    for (const item of state.confirming ?? []) {
      const { id, peer, digits, owner, expiresAt, cancelled } = item;
      if (cancelled || expiresAt + transferLimits.pendingMs <= Date.now()) continue;
      const view: View = {
        id,
        name: peer.name,
        url: peer.url,
        clusterName: state.name,
        digits,
        expiresAt,
        status: 'approved',
        message: messages.approved,
      };
      this.outgoing.set(id, { owner, view, committing: true });
    }
    if (state.confirming?.length) this.retryLater();
  }

  private retryLater(reset = true) {
    if (reset) {
      this.delay = 3000;
      clearTimeout(this.retry);
    }
    if (this.stop.signal.aborted || this.resuming) return;
    this.retry = setTimeout(() => void this.resume(), this.delay).unref();
  }

  private async resolve(state: ClusterState, entry: Confirmation) {
    const { id, key, target, peer, cancelled } = entry;
    const job = this.outgoing.get(id);
    if (job && 'channel' in job && job.polling && !cancelled) return;
    const pairing = pairingId(state.id, peer.id, peer.secret);
    const query = outbound(recoveryPath, state.id, peer.id, key, 1, this.state.address(state, peer.url), { pairing, cancel: cancelled });
    let result: unknown;
    try {
      result = await post(target, recoveryPath, { id, packet: query.packet }, undefined, undefined, this.stop.signal);
    } catch (error) {
      // The proxy of a server whose Core restarts says 404 too.
      const unknown = error instanceof HttpException && [401, 404].includes(error.getStatus());
      if (unknown && Date.now() >= entry.expiresAt + forgotten) return this.finish(entry, 'failed');
      throw error;
    }
    const { status, answer } = query.read(result);
    if (status !== 200 || (answer !== 'complete' && answer !== 'failed')) throw invalid();
    await this.finish(entry, answer);
  }

  private async resume() {
    this.resuming = true;
    this.delay = Math.min(300_000, this.delay * 2);
    let retry = true;
    try {
      const state = await this.state.read();
      if (this.stop.signal.aborted) return;
      await Promise.allSettled((state.confirming ?? []).map((entry) => this.resolve(state, entry)));
      retry = Boolean((await this.state.read()).confirming?.length);
    } catch {
      retry = true;
    } finally {
      this.resuming = false;
      if (retry || this.delay === 3000) this.retryLater(false);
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
        await this.owner(job.owner);
        check(job);
        job.committing = true;
        if (!requestSecret(key)) throw new ConflictException(outdated);
        const { id, digits, expiresAt } = job.view;
        const peer = { ...job.remote, secret: job.channel.pairingSecret(), insecureLan: false };
        const entry = { id, digits, expiresAt, target: job.target, key, peer, owner: job.owner };
        const dropped = await this.state.transaction((state) => {
          this.validate(job, state);
          if (Date.now() >= expiresAt) throw missing();
          state.confirming ??= [];
          state.confirming.push(entry);
          if (state.confirming.length > 12) return state.confirming.shift();
        });
        if (dropped) this.end(dropped.id, 'failed');
        saved = true;
        const confirmed = await this.send(job, 'confirm');
        if (!requestTerminal.has(confirmed.status)) throw invalid();
        await this.finish(entry, confirmed.status);
      } else if (status === 'complete') throw invalid();
      else if (requestTerminal.has(status)) update(job, status);
    } catch (error) {
      if (saved) this.retryLater();
      else if (error instanceof ForbiddenException || (job.committing && (error instanceof ConflictException || error instanceof NotFoundException)))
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
    if (!job || !('channel' in job)) throw missing();
    check(job);
    if (job.owner !== owner || job.view.status !== 'awaiting-approval') throw missing();
    if (digits !== job.view.digits) throw new BadRequestException('The digits do not match. Cancel this request.');
    update(job, 'approved');
    await this.poll(job);
    return { ...job.view };
  }

  /** The password goes to the other server only, sealed for it, and is kept nowhere. */
  async unlock(id: string, owner: number, raw: unknown) {
    const { password, totpCode } = requestFields(raw, ['password', 'totpCode'], 2048);
    if (typeof password !== 'string' || !password) throw new BadRequestException('Type the password.');
    const job = this.outgoing.get(id);
    if (!job || !('channel' in job) || job.owner !== owner || !job.view.ask) throw missing();
    while (job.polling) await sleep(50);
    check(job);
    if (job.view.status !== 'awaiting-approval') throw missing();
    clearTimeout(job.timer);
    job.polling = true;
    try {
      const input = job.channel.request(id, 'allow', 0, { password, totpCode });
      const result = await post(job.target, '/api/cluster/pairing/peer/allow', input, undefined, undefined, this.stop.signal);
      const { status, refused } = requestFields(job.channel.read(result, input.seq, false), ['status', 'refused']);
      if (refused === 'wait') throw new HttpException('Too many attempts. Wait a minute.', 429);
      if (refused === 'code') job.view.ask = 'code';
      if (refused === 'code' && totpCode === undefined) return { ...job.view };
      if (refused) throw new BadRequestException(refused === 'code' ? 'Wrong code.' : 'Wrong password.');
      check(job);
      if (status !== 'approved') throw invalid();
      update(job, 'approved');
    } finally {
      job.polling = false;
      if (job.view.status === 'awaiting-approval') this.schedule(job);
    }
    await this.poll(job);
    return { ...job.view };
  }

  async cancel(id: string, owner: number, incoming: boolean) {
    const outgoing = incoming ? undefined : this.outgoing.get(id);
    if (outgoing && outgoing.owner !== owner) throw missing();
    if (outgoing?.committing) {
      if (Date.now() >= outgoing.view.expiresAt || requestTerminal.has(outgoing.view.status)) throw missing();
      await this.state.transaction((state) => {
        const pending = state.confirming?.find((entry) => entry.id === id && entry.owner === owner);
        if (!pending) throw missing();
        pending.cancelled = true;
      });
      update(outgoing, 'cancelled');
      this.retryLater();
      return { ...outgoing.view };
    }
    const job = incoming ? this.incoming.get(id)?.job : outgoing;
    check(job);
    update(job, 'cancelled');
    if (outgoing && 'channel' in outgoing) {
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
      if (!('channel' in job)) continue;
      clearTimeout(job.timer);
      job.channel.destroy();
    }
    this.incoming.clear();
    this.outgoing.clear();
  }
}
