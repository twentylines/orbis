import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isRecord, UUID_V4 } from '@/common/values';
import { pairingId } from '../cluster/cluster-certificate';
import { assistantFrom, sourcePeer, type ClusterStateService } from '../cluster/cluster-state.service';
import { checkInput, ToolError } from '../agent-access/agent-input';
import { type FileContext, FileWork, checked, makeDownload, type Delivery } from './assistant-file-work';
import { fileTools, filePlan, isFileTool, listed, sources } from './assistant-file-tools';
import type { Input } from './assistant-network';
import type { AssistantDownload } from '@runtipi/common/schemas/assistant';
import { segments } from './assistant-safe-path';
import { collect } from './assistant-archive';

type Job = {
  warning?: boolean;
  stop: AbortController;
  next: number;
  busy: boolean;
  pending?: Promise<IteratorResult<Buffer>>;
  iterator: AsyncIterator<Buffer>;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
};
const block = 640 * 1024;
const invalid = () => new ToolError('This paired file transfer expired or was refused.');
async function* chunks(source: AsyncIterable<Buffer>) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const bytes of source) {
    let index = 0;
    while (index < bytes.length) {
      const take = Math.min(block - size, bytes.length - index);
      parts.push(bytes.subarray(index, index + take));
      size += take;
      index += take;
      if (size === block) {
        yield Buffer.concat(parts, size);
        parts.length = 0;
        size = 0;
      }
    }
  }
  if (size) yield Buffer.concat(parts, size);
}

export class FileChannel {
  private jobs = new Map<string, Job>();
  constructor(private readonly cluster: ClusterStateService) {}
  clear() {
    for (const key of this.jobs.keys()) this.close(key);
  }
  private close(key: string) {
    const job = this.jobs.get(key);
    if (!job) return;
    this.jobs.delete(key);
    clearTimeout(job.timer);
    job.stop.abort();
    void job.iterator.return?.().catch(() => undefined);
  }
  private share(pairing: string, source: AsyncIterable<Buffer>, signal: AbortSignal, stop = new AbortController()) {
    if (this.jobs.size >= 16) throw new ToolError('Too many paired files are open.');
    const id = randomUUID();
    const key = pairing + id;
    const timer = setTimeout(() => this.close(key), 60000).unref();
    this.jobs.set(key, { timer, iterator: chunks(source), stop, signal, next: 0, busy: false });
    return id;
  }
  private async *pull(server: string, pairing: string, id: string, signal: AbortSignal) {
    const send = (op: string, index: number) => this.cluster.send<Input>(server, { action: 'assistant', op, id, index }, pairing);
    let finished = false;
    try {
      let index = 0;
      while (!finished) {
        signal.throwIfAborted();
        const row = await send('fileChunk', index);
        if (row.pending === true) continue;
        if (row.index !== index++ || typeof row.data !== 'string' || row.data.length > 900000) throw invalid();
        finished = row.done === true;
        if (row.warning === true) this.warnings.get(id)?.();
        if (row.data) yield Buffer.from(row.data, 'base64');
      }
    } finally {
      this.warnings.delete(id);
      if (!finished) void send('fileClose', 0).catch(() => undefined);
    }
  }
  private warnings = new Map<string, () => void>();
  async receive(from: string, pairing: string, body: Input, context: (signal: AbortSignal) => Promise<FileContext>) {
    try {
      const { op, id } = body;
      if (typeof id !== 'string' || !UUID_V4.test(id)) throw invalid();
      const state = await this.cluster.read();
      const peer = sourcePeer(state, from, pairing);
      const reverse = pairingId(state.id, from, peer.secret);
      if (op === 'fileClose') {
        this.close(pairing + id);
        return { closed: true };
      }
      if (op === 'fileChunk') {
        const key = pairing + id;
        const job = this.jobs.get(key);
        if (!job || job.signal.aborted || job.busy || job.next !== body.index) throw invalid();
        job.busy = true;
        job.timer.refresh();
        try {
          job.pending ??= job.iterator.next();
          const next = await Promise.race([job.pending, delay(5000, undefined, { ref: false })]);
          if (!next) return { pending: true };
          job.pending = undefined;
          if (job.signal.aborted) throw invalid();
          if (next.done) this.close(key);
          return { index: job.next++, done: !!next.done, data: next.done ? '' : next.value.toString('base64'), warning: job.warning };
        } catch (error) {
          this.close(key);
          throw error;
        } finally {
          job.busy = false;
        }
      }
      const access = assistantFrom(state, from);
      const tool = String(body.tool);
      const definition = fileTools[tool];
      if (access === 'nobody' || !definition || !isFileTool(tool)) throw invalid();
      const input = checkInput(body.input, definition.input, definition.required);
      if (access === 'ask' && !listed(tool, input) && body.confirmed !== true) throw new ToolError('This server requires approval in Ask Orbis.');
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15 * 60000), await this.cluster.commandSignal(from, pairing, access)]);
      const ctx = await context(signal);
      const uploads = isRecord(body.uploads) ? body.uploads : {};
      ctx.upload = (id) => {
        const ref = uploads[id];
        if (typeof ref !== 'string' || !UUID_V4.test(ref)) throw invalid();
        return this.pull(from, reverse, ref, signal);
      };
      let warning = false;
      let ref = '';
      ctx.warn = () => {
        warning = true;
        const job = this.jobs.get(pairing + ref);
        if (job) job.warning = true;
      };
      await filePlan(tool, input, ctx.api);
      const work = new FileWork(ctx);
      const delivery = tool === 'offer_download' ? await work.delivery(input) : undefined;
      const stream =
        delivery?.body ??
        (async function* () {
          yield Buffer.from(JSON.stringify(await work.run(tool, input)));
        })();
      ref = this.share(pairing, stream, signal, stop);
      return { ref, name: delivery?.name, size: delivery?.size, count: delivery?.count, warning };
    } catch (error) {
      return { error: error instanceof ToolError ? error.message : 'The paired server could not open these files.' };
    }
  }

  async run(
    ctx: FileContext,
    tool: string,
    input: Input,
    publish?: (part: AssistantDownload) => Promise<void>,
    peer?: { id: string; pairing: string; confirmed: boolean },
  ): Promise<Input> {
    const work = new FileWork(ctx);
    if (!peer) {
      if (tool === 'offer_download') return makeDownload(ctx, String(input.name), () => work.delivery(input), publish);
      return work.run(tool, input);
    }
    const uploads: Record<string, string> = {};
    const state = await this.cluster.read();
    const target = state.peers.find((p) => p.id === peer.id);
    if (!target || pairingId(state.id, peer.id, target.secret) !== peer.pairing) throw invalid();
    const reverse = pairingId(peer.id, state.id, target.secret);
    try {
      for (const item of sources(tool, input))
        if (item.upload) {
          const id = String(item.upload);
          if (!ctx.conversation || !UUID_V4.test(id)) throw invalid();
          const file = await ctx.files.find(ctx.api.userId, id, ctx.conversation);
          segments(file.file.name);
          if (!item.name && tool === 'offer_download') item.name = file.file.name;
          if (uploads[id]) continue;
          const source = async function* () {
            const { handle } = await ctx.files.open(ctx.api.userId, id, ctx.conversation);
            try {
              yield* handle.createReadStream({ autoClose: false, signal: ctx.signal });
            } finally {
              await handle.close();
            }
          };
          uploads[id] = this.share(reverse, checked(source(), ctx, file.file.name), ctx.signal);
        }
      const prepare = async (): Promise<Delivery> => {
        const row = await this.cluster.send<Input>(
          peer.id,
          { action: 'assistant', op: 'fileStart', id: randomUUID(), input, tool, uploads, confirmed: peer.confirmed },
          peer.pairing,
        );
        if (row.error) throw new ToolError(String(row.error));
        if (typeof row.ref !== 'string' || !UUID_V4.test(row.ref)) throw invalid();
        if (ctx.warn) this.warnings.set(row.ref, ctx.warn);
        return {
          name: String(row.name ?? input.name),
          size: typeof row.size === 'number' && row.size > 0 ? row.size : undefined,
          count: typeof row.count === 'number' ? row.count : undefined,
          body: this.pull(peer.id, peer.pairing, row.ref, ctx.signal),
        };
      };
      if (tool === 'offer_download') return await makeDownload(ctx, String(input.name), prepare, publish);
      const bytes = await collect((await prepare()).body, 8 * 1024 ** 2);
      return JSON.parse(bytes.toString());
    } finally {
      for (const ref of Object.values(uploads)) this.close(reverse + ref);
    }
  }
}
