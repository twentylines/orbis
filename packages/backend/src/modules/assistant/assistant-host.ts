import type { AssistantModel, AssistantChoice } from '@runtipi/common/schemas/assistant';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { privateCommandText } from './assistant-command';
import { isRecord } from '@/common/values';
import { readAiLimit } from '../widgets/ai-usage';
import type { FoundProgram } from './assistant-origin';

const maximumLine = 256 * 1024;

/** One that is installed for an account, or why there is none. */
type HostProgram = { id: string; program: string; managed?: boolean; signedIn?: boolean; account?: string; reason?: string };
export type HostEvent = {
  steer?: string;
  steered?: string;
  rejected?: string;
  search?: string;
  used?: number;
  size?: number;
  compacted?: boolean;
  compacting?: boolean;
  before?: number;
  after?: number;
  fallback?: boolean;
  text?: string;
  paragraph?: true;
  done?: true;
  kept?: string;
  failed?: string;
  said?: string;
};
export type HostQuestion = AssistantChoice & {
  files?: { mime: string; data: string }[];
  sha256: string;
  key: string;
  rules: string;
  question: string;
};

export class HostProblem extends Error {
  constructor(
    message: string,
    readonly refused = false,
  ) {
    super(message);
  }
}

function open(endpoint: string, body: unknown, signal: AbortSignal, stop?: AbortSignal) {
  const socketPath = process.env.ORBIS_HOST_SOCKET;
  if (!socketPath || !path.isAbsolute(socketPath)) throw new HostProblem('The Orbis host service is not connected.', true);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        path: endpoint,
        method: payload === undefined ? 'GET' : 'POST',
        signal,
        headers: payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      },
      resolve,
    );
    request.on('error', (error: NodeJS.ErrnoException) =>
      reject(['ENOENT', 'ECONNREFUSED'].includes(error.code ?? '') ? new HostProblem('The Orbis host service is not running.', true) : error),
    );
    if (stop) {
      // The Host sees EOF as cancellation. Keep the response side open for the final service state.
      const cancel = () => {
        if (request.socket) request.socket.end();
        else request.destroy();
      };
      stop.addEventListener('abort', cancel, { once: true });
      request.on('close', () => stop.removeEventListener('abort', cancel));
    }
    request.end(payload);
  });
}

async function whole(response: http.IncomingMessage, expected = 200) {
  let text = '';
  for await (const chunk of response.setEncoding('utf8')) {
    text += chunk;
    if (text.length > maximumLine) throw new HostProblem('The Orbis host service sent more than Orbis accepts.');
  }
  const answer: unknown = JSON.parse(text);
  if (response.statusCode === expected) return answer;
  if (response.statusCode === 404) throw new HostProblem('Update the Orbis host service to use the assistant.', true);
  throw new HostProblem(
    isRecord(answer) && typeof answer.error === 'string' ? answer.error : 'The Orbis host service refused this.',
    response.statusCode === 409,
  );
}

const within = (milliseconds: number, signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(milliseconds)]);

export async function readHostPrograms(signal: AbortSignal): Promise<HostProgram[]> {
  const answer = await whole(await open('/v1/assistant', undefined, within(45_000, signal)));
  return isRecord(answer) && Array.isArray(answer.programs) ? (answer.programs as HostProgram[]) : [];
}

export async function identifyProgram(program: string, signal: AbortSignal): Promise<FoundProgram> {
  const { account, sha256, version, everyone } = (await whole(await open('/v1/assistant/identify', { program }, within(45_000, signal)))) as Record<
    string,
    unknown
  >;
  if (typeof account !== 'string' || typeof sha256 !== 'string') throw new HostProblem('Update the Orbis host service to use the assistant.');
  return { account, sha256, version: typeof version === 'string' ? version : null, everyone: everyone === true };
}

/** Starts the program locked in, without a question, to see whether it is signed in and stays locked in. */
export async function checkProgram(program: string, sha256: string, signal: AbortSignal) {
  const answer = await whole(await open('/v1/assistant/check', { program, sha256 }, within(60_000, signal)));
  const { state, reason, plan } = isRecord(answer) ? answer : {};
  return {
    state: (['ready', 'signed-out'] as const).find((one) => one === state) ?? ('blocked' as const),
    reason: typeof reason === 'string' ? reason : '',
    plan: typeof plan === 'string' ? plan : undefined,
  };
}

/** Frees the space that the copies of the programs take on this server. The next use makes them again. */
export const clearPrograms = async (reset = false) =>
  void (await whole(await open(reset ? '/v1/assistant/reset' : '/v1/assistant/clear', {}, AbortSignal.timeout(5_000))));

export type Startup = Omit<HostQuestion, 'key' | 'question'>;
type Place = { userId: number; sessionId: string; conversation?: string };

export class Standby {
  revision = 0;
  private waiting?: { id: string; place: Place; startup: Startup; stop: AbortController; prefix?: string; facts?: boolean };

  constructor(private readonly connected: (place: Place) => boolean) {}

  private current(place: Place) {
    try {
      return this.connected(place);
    } catch {
      return false;
    }
  }

  cancel() {
    this.revision += 1;
    this.waiting?.stop.abort();
    this.waiting = undefined;
  }

  async start(place: Place, startup: Startup, replace = false) {
    if (!this.current(place)) return;
    if (this.waiting) {
      if (!replace || this.waiting.place.sessionId !== place.sessionId || this.matches(place, startup)) return;
      this.cancel();
    }
    const id = randomUUID();
    const stop = new AbortController();
    this.waiting = { id, place, startup, stop };
    const watch = setInterval(() => {
      if (!this.current(place)) stop.abort();
    }, 250);
    try {
      const { program, sha256, model, effort, speed, rules } = startup;
      const body = { program, sha256, model, effort, speed, rules, live: true, standby: id };
      await whole(await open('/v1/assistant/check', body, within(10000, stop.signal)));
    } finally {
      clearInterval(watch);
      if (this.waiting?.id === id) this.waiting = undefined;
    }
  }

  private matches(place: Place, startup: Startup) {
    return (
      this.waiting &&
      this.waiting.place.userId === place.userId &&
      this.waiting.place.sessionId === place.sessionId &&
      this.waiting.place.conversation === place.conversation &&
      isDeepStrictEqual(this.waiting.startup, startup)
    );
  }

  /** What was read of the server for an earlier answer is only outweighed by a new reading, so `facts` says whether there is one. */
  continuation(place: Place, startup: Startup, question: string, facts: boolean, history: () => string | undefined) {
    const revision = this.revision;
    const prefix = this.matches(place, startup) ? this.waiting?.prefix : undefined;
    const next = prefix && (facts || !this.waiting?.facts) && question.startsWith(prefix) ? question.slice(prefix.length) : undefined;
    if (prefix && !next) this.cancel();
    return {
      next,
      hold: (id: string, response: http.IncomingMessage, stop: AbortController) => {
        if (this.revision !== revision || this.waiting || !this.current(place) || stop.signal.aborted) return false;
        const prefix = history();
        if (!prefix) return false;
        if (response.destroyed) return false;
        response.once('error', () => stop.abort());
        this.waiting = { id, place, startup, stop, prefix, facts };
        const end = Date.now() + 120_000;
        const watch = setInterval(() => {
          if (Date.now() >= end || !this.current(place)) stop.abort();
        }, 250);
        const release = () => {
          clearInterval(watch);
          if (this.waiting?.id === id) this.waiting = undefined;
        };
        response.once('close', release);
        response.once('end', release);
        stop.signal.addEventListener('abort', release, { once: true });
        return true;
      },
    };
  }

  take(place: Place, startup: Startup, signal: AbortSignal, next?: string) {
    const pending = this.waiting;
    if (!pending) return;
    if ((pending.prefix && !next) || pending.stop.signal.aborted || !this.current(place) || !this.matches(place, startup)) {
      this.waiting = undefined;
      pending.stop.abort();
      return;
    }
    this.waiting = undefined;
    signal.addEventListener('abort', () => pending.stop.abort(), { once: true });
    return pending.id;
  }
}

type Continuation = ReturnType<Standby['continuation']>;
export const askHost = (question: HostQuestion, signal: AbortSignal, standby?: string, keep?: Continuation) =>
  events<HostEvent>(
    'answer',
    { ...question, live: !!question.key, standby, keep: keep ? true : undefined, next: standby ? keep?.next : undefined },
    signal,
    keep,
  );
export const steerHost = (id: string, text: string, signal: AbortSignal) =>
  open('/v1/assistant/steer', { id, text }, within(5000, signal)).then(whole);
export type Invitation = { id: string; url: string; userCode?: string };
export const signIn = (program: string, signal: AbortSignal) => events<Invitation | { error?: string; done?: boolean }>('login', { program }, signal);
export const sendCode = (id: string, code: string, signal: AbortSignal) => open('/v1/assistant/code', { id, code }, within(5000, signal)).then(whole);
export const manageProgram = (program: string, action: string, signal: AbortSignal) =>
  open('/v1/assistant/manage', { program, action }, within(600000, signal)).then(whole);
export const readModels = async (program: string, sha256: string, refresh: boolean, signal: AbortSignal) =>
  (await whole(await open('/v1/assistant/models', { program, sha256, refresh }, within(60000, signal)))) as {
    models: AssistantModel[];
    refresh?: boolean;
  };

export const readLimits = async (program: string, sha256: string, signal: AbortSignal) => {
  const answer = await whole(await open('/v1/assistant/limits', { program, sha256 }, within(40_000, signal)));
  return isRecord(answer) && Array.isArray(answer.limits) ? answer.limits.slice(0, 16).map(readAiLimit) : [];
};

async function* events<T>(endpoint: string, question: unknown, signal: AbortSignal, keep?: Continuation): AsyncGenerator<T> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  let held = false;
  let response: http.IncomingMessage | undefined;
  try {
    response = await open(`/v1/assistant/${endpoint}`, question, stop.signal);
    if (response.statusCode !== 200) {
      await whole(response);
      return;
    }
    let rest = '';
    for await (const chunk of response.setEncoding('utf8').iterator({ destroyOnReturn: false })) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      if (rest.length > maximumLine) throw new HostProblem('The Orbis host service sent more than Orbis accepts.');
      for (const line of lines)
        if (line) {
          const value = JSON.parse(line);
          if (keep && value.done === true && typeof value.kept === 'string') {
            held = keep.hold(value.kept, response, stop);
            if (held) response.resume();
            yield value as T;
            return;
          }
          yield value as T;
        }
    }
  } finally {
    signal.removeEventListener('abort', abort);
    if (!held) response?.destroy();
  }
}

export async function powerRequest(body: { action: string; planId?: unknown } | undefined, signal: AbortSignal) {
  return whole(await open('/v1/orbis/power', body, within(15000, signal)), body ? 202 : 200);
}

export async function diskOverview(signal: AbortSignal) {
  return whole(await open('/v2/assistant/disks', undefined, within(10000, signal)));
}

export async function serverCommand(body: Record<string, unknown>, stop: AbortSignal) {
  stop.throwIfAborted();
  const service = /^\s*systemctl\s/.test(String(body.command)) && body.access !== 'read';
  const deadline = AbortSignal.timeout(130000);
  const answer = await whole(
    await open('/v2/assistant/command', body, service ? deadline : AbortSignal.any([deadline, stop]), service ? stop : undefined),
  );
  if (!isRecord(answer) || typeof answer.exit !== 'number' || typeof answer.output !== 'string')
    throw new HostProblem('The Host could not confirm the result. Check the server before trying again.');
  let output = privateCommandText(answer.output);
  const cut = JSON.stringify(output).length > 57000;
  if (cut) output = `${output.slice(0, 4500)}\n[Middle of output omitted]\n${output.slice(-4500)}`;
  const hint =
    typeof answer.hint === 'string'
      ? privateCommandText(answer.hint)
      : body.access === 'read' && answer.exit !== 0 && /read-only file system|operation not permitted|permission denied/i.test(output)
        ? 'Read access cannot make changes. If a change is needed, submit a separate repair for approval.'
        : undefined;
  return { ...answer, uncertain: answer.uncertain === true || undefined, exit: answer.exit, output, cut: cut || answer.cut === true, hint };
}

export async function hostFile(path: string, op: 'stat' | 'list' | 'read', signal: AbortSignal) {
  const response = await open('/v2/assistant/files', { path, op }, signal);
  if (response.statusCode !== 200) await whole(response);
  return response;
}
