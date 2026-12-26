import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException, type OnModuleDestroy } from '@nestjs/common';
import type { IncomingTransfer, OutgoingTransfer, SetupCredentials, TransferRequests } from '@runtipi/common/types';
import { isRecord } from '@/common/values';
import { AuthService } from '../auth/auth.service';
import { BackupImportsService } from '../system-backups/backup-imports.service';
import { SystemBackupsService, type TransferArchiveGrant } from '../system-backups/system-backups.service';
import { Channel, commitment, ephemeral, Interrupted, type Control } from './transfer-channel';
import { TransferTransport, transferLimits, privateTransferAddress, type TransferTarget } from './transfer-transport';
import { requestFields, requestId, requestSecret, requestTerminal } from './receiver-request.types';

type Incoming = {
  view: IncomingTransfer;
  address: string;
  commit: string;
  pending?: ReturnType<typeof ephemeral>;
  channel?: Channel;
  final?: ReturnType<Channel['reply']>;
  owner?: number;
  grant?: TransferArchiveGrant;
  timer?: NodeJS.Timeout;
  output?: Readable;
  offset: number;
  attempt?: number;
};
type Outgoing = {
  view: OutgoingTransfer;
  owner: number;
  target: TransferTarget;
  channel: Channel;
  abort: AbortController;
  timer?: NodeJS.Timeout;
  done?: Promise<void>;
};
const missing = () => new NotFoundException('This transfer is unavailable or expired. Start again.');
const invalid = () => new BadRequestException('The other server sent an invalid transfer. Start again and compare the digits.');
const validBytes = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 52 && value <= transferLimits.bytes;
const reason = (error: unknown, fallback: string) => (error instanceof HttpException ? error.message.slice(0, 1024) : fallback);
const waiting = 'Compare the six digits on both servers. Approve only if they match.';

@Injectable()
export class ReceiverRequestService implements OnModuleDestroy {
  private readonly incoming = new Map<string, Incoming>();
  private readonly outgoing = new Map<string, Outgoing>();
  private creating = false;
  private closing = false;

  constructor(
    private readonly backups: SystemBackupsService,
    private readonly imports: BackupImportsService,
    private readonly auth: AuthService,
    private readonly transport: TransferTransport,
  ) {}

  private clean() {
    const now = Date.now();
    for (const [id, source] of this.incoming) {
      if (now >= source.view.expiresAt) this.finish(source, 'expired', 'This transfer expired. Start again.');
      if (now >= source.view.expiresAt + transferLimits.transferMs) this.incoming.delete(id);
    }
    for (const [id, destination] of this.outgoing) {
      if (now >= destination.view.expiresAt + transferLimits.transferMs && !destination.done) this.outgoing.delete(id);
    }
  }

  private view(source: Incoming) {
    const { view, grant } = source;
    if (view.status === 'exporting' && grant) view.exportProgress = grant.progress();
    else delete view.exportProgress;
    return { ...view };
  }

  list(owner: number): TransferRequests {
    this.clean();
    return {
      version: 2,
      incoming: [...this.incoming.values()].filter((s) => s.view.digits && (s.owner === undefined || s.owner === owner)).map((s) => this.view(s)),
      outgoing: [...this.outgoing.values()].filter((s) => s.owner === owner).map((s) => ({ ...s.view })),
    };
  }

  private deadline(source: Incoming, duration: number) {
    clearTimeout(source.timer);
    source.view.expiresAt = Date.now() + duration;
    source.timer = setTimeout(() => this.finish(source, 'expired', 'This transfer expired. Start again.'), duration).unref();
  }

  private state(source: Incoming) {
    const { status, message, totalBytes, encryption, exportProgress } = this.view(source);
    return { status, message, totalBytes, encryption, exportProgress };
  }

  private finish(source: Incoming, status: 'failed' | 'cancelled' | 'expired' | 'complete' | 'rejected', message: string) {
    if (requestTerminal.has(source.view.status)) return;
    clearTimeout(source.timer);
    source.view.status = status;
    source.view.message = message;
    source.pending = undefined;
    source.final = source.channel?.reply(0, this.state(source));
    source.channel?.destroy();
    source.channel = undefined;
    source.output?.destroy();
    void source.grant?.cancel().catch(() => undefined);
    source.grant = undefined;
  }

  peerRequest(body: unknown, address: string) {
    this.clean();
    const { version, commit } = requestFields(body, ['version', 'commit']);
    if (this.closing || !privateTransferAddress(address) || version !== 2 || !requestSecret(commit)) throw invalid();
    const requests = [...this.incoming.values()];
    const active = requests.filter((s) => !requestTerminal.has(s.view.status));
    if (
      requests.some((s) => s.commit === commit) ||
      active.some((s) => s.address === address) ||
      requests.length >= transferLimits.jobs ||
      active.length >= transferLimits.offers
    )
      throw new ConflictException('Finish or cancel the existing transfer first.');
    const id = randomUUID();
    const pending = ephemeral();
    const source: Incoming = {
      address,
      pending,
      commit,
      offset: 0,
      view: { id, version: 2, status: 'awaiting-approval', digits: '', expiresAt: 0, totalBytes: null, completedBytes: 0, message: waiting },
    };
    this.incoming.set(id, source);
    this.deadline(source, transferLimits.pendingMs);
    return { version: 2, id, key: pending.key };
  }

  private source(id: unknown, address: string) {
    this.clean();
    const source = requestId(id) && this.incoming.get(id);
    if (!source || this.closing || source.address !== address) throw missing();
    return source;
  }

  reveal(body: unknown, address: string) {
    const { id, key, opening, proof } = requestFields(body, ['id', 'key', 'opening', 'proof']);
    const source = this.source(id, address);
    const pair = source.pending;
    if (!pair || !requestSecret(key) || !requestSecret(opening) || commitment(key, opening) !== source.commit) throw invalid();
    const channel = pair.agree(source.view.id, pair.key, key, opening, 'sender');
    const input = requestFields(proof, ['id', 'seq', 'data']);
    if (input.id !== id) throw invalid();
    const { seq } = channel.accept(input, 'status');
    source.pending = undefined;
    source.channel = channel;
    source.view.digits = channel.digits;
    return channel.reply(seq, this.state(source));
  }

  private peer(body: unknown, address: string, action: Control) {
    const input = requestFields(body, ['id', 'seq', 'data']);
    const source = this.source(input.id, address);
    if (!source.channel && !source.final) throw missing();
    const accepted = source.channel?.accept(input, action);
    return { source, seq: accepted?.seq ?? 0, offset: accepted?.offset ?? 0 };
  }

  peerStatus(body: unknown, address: string) {
    const { source, seq } = this.peer(body, address, 'status');
    return source.final ?? source.channel?.reply(seq, this.state(source));
  }

  received(body: unknown, address: string) {
    const { source } = this.peer(body, address, 'received');
    if (!source.final) {
      if (source.view.status !== 'sending' || source.view.completedBytes !== source.view.totalBytes) throw missing();
      this.finish(source, 'complete', 'Backup received by the other server.');
    }
    return source.final;
  }

  peerCancel(body: unknown, address: string) {
    const { source } = this.peer(body, address, 'cancel');
    this.finish(source, 'cancelled', 'The other server stopped the transfer.');
    return source.final;
  }

  private async decide(id: string, owner: number, answer: (source: Incoming) => Promise<void>) {
    this.clean();
    const source = this.incoming.get(id);
    if (!source?.channel || source.view.status !== 'awaiting-approval' || this.closing) throw missing();
    source.view.status = 'approving';
    source.owner = owner;
    try {
      await answer(source);
      return this.view(source);
    } catch (error) {
      if (source.view.status === 'approving') {
        source.view.status = 'awaiting-approval';
        source.owner = undefined;
      }
      throw error;
    }
  }

  async approve(
    id: string,
    owner: number,
    credentials: SetupCredentials,
    digits: unknown,
    encryption: unknown = 'source-account-password',
    passphrase?: unknown,
  ) {
    return this.decide(id, owner, async (source) => {
      if (digits !== source.view.digits) throw new BadRequestException('The digits do not match. Refuse this request and start again.');
      if (
        (encryption !== 'source-account-password' && encryption !== 'separate-passphrase') ||
        (encryption === 'source-account-password' && passphrase !== undefined)
      )
        throw invalid();
      const key = encryption === 'source-account-password' ? credentials.password : passphrase;
      if (typeof key !== 'string' || key.length < 8 || !key.trim() || key.length > 1024)
        throw new BadRequestException('Choose a separate backup passphrase between 8 and 1024 characters.');
      const grant = await this.backups.startTransferExport(owner, credentials, key, id, Date.now() + transferLimits.transferMs);
      if (this.closing || !source.channel || grant.requestId !== id || Date.now() >= source.view.expiresAt) {
        await grant.cancel();
        throw missing();
      }
      source.grant = grant;
      source.view.encryption = encryption;
      source.view.status = 'exporting';
      source.view.message = 'Creating an encrypted backup.';
      this.deadline(source, transferLimits.transferMs);
      void grant.ready
        .then(({ bytes }) => {
          if (source.view.status !== 'exporting') return;
          if (!validBytes(bytes)) return this.finish(source, 'failed', 'The backup is empty or larger than 1 TiB.');
          source.view.totalBytes = bytes;
          source.view.status = 'ready';
          source.view.message = 'The backup is ready to send.';
        })
        .catch((error) => this.finish(source, 'failed', reason(error, 'The old server could not make the backup.')));
    });
  }

  reject(id: string, owner: number, credentials: SetupCredentials) {
    return this.decide(id, owner, async (source) => {
      await this.auth.verifySensitiveAction(owner, credentials.password, credentials.totpCode);
      this.finish(source, 'rejected', 'The old server refused the digits. Start again and compare both screens.');
    });
  }

  cancelIncoming(id: string, owner: number) {
    this.clean();
    const source = this.incoming.get(id);
    if (!source || source.owner !== owner) throw missing();
    this.finish(source, 'cancelled', 'The old server stopped the transfer.');
    return this.view(source);
  }

  async peerFile(body: unknown, address: string) {
    const { source, seq, offset } = this.peer(body, address, 'file');
    const { view, channel, grant } = source;
    const total = view.totalBytes;
    if (!channel || !grant || !total || !['ready', 'sending'].includes(view.status) || offset < source.offset || offset > view.completedBytes)
      throw missing();
    const framing = channel.stream(seq, offset, total);
    source.output?.destroy();
    source.attempt = seq;
    source.offset = offset;
    view.status = 'sending';
    view.message = 'Sending the backup.';
    const opened = await grant.open(offset).catch((error) => {
      this.finish(source, 'failed', reason(error, 'The backup is no longer available.'));
      throw missing();
    });
    if (opened.bytes !== total) this.finish(source, 'failed', 'The backup changed while it was being sent.');
    if (!source.channel || source.attempt !== seq) {
      opened.stream.destroy();
      throw missing();
    }
    const stream = Readable.from(
      framing.records(opened.stream, true, (position) => {
        view.completedBytes = position;
      }),
      { objectMode: false },
    );
    source.output = stream;
    stream.on('error', () => {
      if (source.attempt === seq && (opened.stream.errored || opened.stream.readableEnded))
        this.finish(source, 'failed', 'The old server could not read its backup.');
    });
    stream.once('close', () => opened.stream.destroy());
    return { stream, bytes: framing.length };
  }

  async create(owner: number, origin: unknown, credentials: SetupCredentials, confirmed: unknown) {
    if (confirmed !== true) throw new BadRequestException('Confirm that you want a backup from this server.');
    this.clean();
    if (this.closing || this.creating || this.outgoing.size >= transferLimits.jobs || [...this.outgoing.values()].some((s) => s.done))
      throw new ConflictException('Finish or cancel the existing transfer first.');
    this.creating = true;
    let importId: string | undefined;
    let channel: Channel | undefined;
    try {
      const target = await this.transport.resolve(origin);
      importId = (await this.imports.create(owner, credentials)).id;
      const pair = ephemeral();
      const offer = requestFields(await this.transport.pair(target, { version: 2, commit: pair.commit }), ['version', 'id', 'key']);
      if (offer.version !== 2 || !requestId(offer.id) || !requestSecret(offer.key) || this.outgoing.has(offer.id)) throw invalid();
      const id = offer.id;
      channel = pair.agree(id, offer.key, pair.key, pair.opening, 'receiver');
      const proof = channel.request(id, 'status');
      const reply = await this.transport.json(target, 'reveal', { id, key: pair.key, opening: pair.opening, proof }, AbortSignal.timeout(12_000));
      const state = channel.read(reply, proof.seq);
      if (this.closing || !isRecord(state) || state.status !== 'awaiting-approval') throw invalid();
      const destination: Outgoing = {
        owner,
        target,
        channel,
        abort: new AbortController(),
        view: {
          version: 2,
          id,
          importId,
          sourceOrigin: target.origin,
          digits: channel.digits,
          status: 'awaiting-source-approval',
          expiresAt: 0,
          totalBytes: null,
          completedBytes: 0,
          message: waiting,
          requiresReview: true,
        },
      };
      this.outgoing.set(id, destination);
      this.timeout(destination, transferLimits.pendingMs);
      destination.done = this.receive(destination).finally(() => {
        destination.done = undefined;
      });
      return { ...destination.view };
    } catch (error) {
      channel?.destroy();
      if (importId) await this.imports.remove(importId).catch(() => undefined);
      if (error instanceof Interrupted) throw new BadRequestException('The connection broke before pairing finished. Try again.');
      throw error;
    } finally {
      this.creating = false;
    }
  }

  private timeout(destination: Outgoing, duration: number) {
    clearTimeout(destination.timer);
    destination.view.expiresAt = Date.now() + duration;
    destination.timer = setTimeout(() => {
      destination.view.status = 'expired';
      destination.view.message = 'This transfer expired. Start again.';
      destination.abort.abort();
    }, duration).unref();
  }

  private async control(destination: Outgoing, action: Exclude<Control, 'file'>) {
    const { channel, target, view } = destination;
    const request = channel.request(view.id, action);
    const endpoint = action === 'status' ? 'request-status' : action === 'cancel' ? 'request-cancel' : 'received';
    const signal = action === 'cancel' ? AbortSignal.timeout(5000) : destination.abort.signal;
    const response = await this.transport.json(target, endpoint, request, signal);
    const state = channel.read(response, request.seq);
    if (!isRecord(state) || typeof state.status !== 'string' || typeof state.message !== 'string') throw invalid();
    return state;
  }

  private async ready(destination: Outgoing) {
    const { view, abort } = destination;
    while (true) {
      abort.signal.throwIfAborted();
      try {
        const state = await this.control(destination, 'status');
        abort.signal.throwIfAborted();
        if (state.status === 'rejected' || state.status === 'failed' || state.status === 'expired' || state.status === 'cancelled') {
          view.status = state.status;
          view.message = String(state.message).slice(0, 1024);
          throw missing();
        }
        if (state.status === 'awaiting-approval' || state.status === 'approving') {
          view.message = waiting;
        } else {
          if (state.encryption !== 'source-account-password' && state.encryption !== 'separate-passphrase') throw invalid();
          if (!view.encryption) this.timeout(destination, transferLimits.transferMs);
          view.encryption = state.encryption;
          if (state.status === 'ready' || state.status === 'sending') {
            if (!validBytes(state.totalBytes) || (view.totalBytes && view.totalBytes !== state.totalBytes)) throw invalid();
            delete view.exportProgress;
            view.totalBytes = state.totalBytes;
            return state.totalBytes;
          }
          if (state.status !== 'exporting' || view.totalBytes) throw invalid();
          view.status = 'source-exporting';
          view.message = 'The old server is making an encrypted backup.';
          const progress = state.exportProgress;
          if (
            isRecord(progress) &&
            typeof progress.stage === 'string' &&
            typeof progress.completedBytes === 'number' &&
            (progress.totalBytes === null || typeof progress.totalBytes === 'number')
          ) {
            view.exportProgress = { stage: progress.stage, completedBytes: progress.completedBytes, totalBytes: progress.totalBytes };
          }
        }
      } catch (error) {
        if (!(error instanceof Interrupted)) throw error;
        view.message = 'Connection lost. Trying again.';
      }
      await delay(3000, undefined, { signal: abort.signal });
    }
  }

  private async *download(destination: Outgoing, total: number) {
    const { view, channel, target, abort } = destination;
    while (true) {
      abort.signal.throwIfAborted();
      const offset = view.completedBytes;
      const request = channel.request(view.id, 'file', offset);
      const framing = channel.stream(request.seq, offset, total);
      try {
        const input = await this.transport.download(target, request, framing.length, abort.signal);
        view.status = 'receiving';
        view.message = 'Receiving the encrypted backup.';
        yield* framing.records(input, false, (position) => {
          view.completedBytes = position;
        });
        return;
      } catch (error) {
        abort.signal.throwIfAborted();
        if (error instanceof BadRequestException) throw error;
        view.message = 'Connection lost. Resuming from the last verified part.';
        await delay(3000, undefined, { signal: abort.signal });
        await this.ready(destination);
      }
    }
  }

  private async receive(destination: Outgoing) {
    const { view, abort, channel } = destination;
    let stream: Readable | undefined;
    try {
      const total = await this.ready(destination);
      stream = Readable.from(this.download(destination, total), { objectMode: false });
      const result = await this.imports.receive(view.importId, stream, String(total), abort.signal);
      abort.signal.throwIfAborted();
      if (result.status !== 'uploaded' || view.completedBytes !== total) throw invalid();
      while (true) {
        try {
          const final = await this.control(destination, 'received');
          abort.signal.throwIfAborted();
          if (final.status !== 'complete') throw new BadRequestException(String(final.message).slice(0, 1024));
          break;
        } catch (error) {
          if (!(error instanceof Interrupted)) throw error;
          await delay(3000, undefined, { signal: abort.signal });
        }
      }
      view.status = 'complete';
      view.message = 'Backup received. Check it with the old account password or backup passphrase.';
    } catch (error) {
      if (!requestTerminal.has(view.status)) {
        view.status = 'failed';
        view.message = reason(error, 'The transfer stopped. Check the connection and try again.');
      }
    } finally {
      clearTimeout(destination.timer);
      stream?.destroy();
      if (view.status !== 'complete') {
        if (view.status === 'failed' || view.status === 'cancelled')
          await this.control(destination, 'cancel').catch(() => {
            if (view.status === 'cancelled') view.message = 'Stopped here. The old server could not be reached and its request will expire.';
          });
        await this.imports.remove(view.importId).catch(() => undefined);
      }
      channel.destroy();
    }
  }

  async cancelOutgoing(id: string, owner: number) {
    const destination = this.outgoing.get(id);
    if (!destination || destination.owner !== owner) throw missing();
    if (!requestTerminal.has(destination.view.status)) {
      destination.view.status = 'cancelled';
      destination.view.message = 'Transfer stopped. Nothing was restored.';
      destination.abort.abort();
    }
    await destination.done;
    return { ...destination.view };
  }

  async onModuleDestroy() {
    this.closing = true;
    for (const source of this.incoming.values()) this.finish(source, 'cancelled', 'The old server restarted.');
    for (const destination of this.outgoing.values()) destination.abort.abort();
    await Promise.allSettled([...this.outgoing.values()].map((s) => s.done));
    this.incoming.clear();
    this.outgoing.clear();
  }
}
