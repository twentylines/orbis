import { isRecord } from '@/common/values';
import { agentTickets, type TicketAgent } from './agent-tickets';
import { notUnderstood, ToolError } from './agent-input';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Query = Record<string, string | number | undefined>;
type Headers = Record<string, string>;

/** Fills in a route such as /apps/:urn. A value can never add a path segment of its own. */
export function apiPath(route: string, values: Record<string, unknown> = {}, query: Query = {}) {
  const path = route.replace(/:(\w+)/g, (_match, name: string) => {
    const value = String(values[name] ?? '');
    if (!value || value === '.' || value === '..') throw new ToolError(`"${name}" is not valid.`);
    return encodeURIComponent(value).replaceAll('%3A', ':');
  });
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) if (value !== undefined) search.set(name, String(value));
  return `/api${path}${search.size ? `?${search}` : ''}`;
}

function explained(status: number, message: string) {
  const lines = message.split('\n').filter(Boolean);
  const checked = /^(?:[\w$-]+|\[[^\]]+\])(?:\.[\w$-]+|\[[^\]]+\])* must (?:be|have|match) .*[^.]$/;
  if (status !== 400 || !lines.length || !lines.every((line) => checked.test(line))) return message;
  return notUnderstood(lines);
}

export class AgentApi {
  historyReviewId?: string;
  private pendingApp?: { path: string; read: Promise<unknown> };
  constructor(
    private readonly port: number,
    readonly userId: number,
    private readonly agent: TicketAgent,
    private readonly translate: (message: string, values?: Record<string, string>) => string,
    private readonly beforeWrite?: () => Promise<void>,
    private readonly signal?: AbortSignal,
    readonly inside = true,
  ) {}

  /** Uses the same route as the dashboard, so its checks, locks and maintenance gate all apply. */
  async call(method: Method, path: string, body?: unknown, extra: Headers = {}): Promise<unknown> {
    if (method !== 'GET') {
      this.pendingApp = undefined;
      await this.beforeWrite?.();
    }
    const origin = `http://127.0.0.1:${this.port}`;
    const multipart = body instanceof FormData;
    const timeout = AbortSignal.timeout(path === '/api/system/platform-access/apps' ? 1500 : 5 * 60_000);
    const response = await fetch(origin + path, {
      method,
      redirect: 'error',
      headers: {
        authorization: agentTickets.issue(this.userId, method, path, this.agent),
        origin,
        ...extra,
        ...(body === undefined || multipart ? {} : { 'content-type': 'application/json' }),
      },
      body: multipart ? body : JSON.stringify(body),
      signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
    });
    const text = await response.text();
    let answer: unknown = text;
    try {
      answer = text ? JSON.parse(text) : null;
    } catch {
      // Some routes answer in plain text.
    }
    if (response.ok) return answer;
    const message = isRecord(answer) && typeof answer.message === 'string' ? answer.message : `Orbis refused this request (${response.status}).`;
    const values = isRecord(answer) && isRecord(answer.intlParams) ? (answer.intlParams as Record<string, string>) : undefined;
    throw new ToolError(explained(response.status, this.translate(message, values)));
  }

  async *historyFile(id: string, signal: AbortSignal) {
    const path = apiPath('/system-backups/history/taken/:id/download', { id });
    const origin = `http://127.0.0.1:${this.port}`;
    const response = await fetch(origin + path, {
      method: 'POST',
      headers: { origin, authorization: agentTickets.issue(this.userId, 'POST', path, this.agent) },
      redirect: 'error',
      signal,
    });
    if (!response.ok || !response.body) throw new ToolError('Memory Lane could not open this file.');
    for await (const chunk of response.body) yield Buffer.from(chunk);
  }
  get(route: string, values?: Record<string, unknown>, query?: Query) {
    const path = apiPath(route, values, query);
    if (!this.inside || route !== '/apps/:urn') return this.call('GET', path);
    if (this.pendingApp?.path === path) return this.pendingApp.read;
    const read = this.call('GET', path).finally(() => {
      if (this.pendingApp?.read === read) this.pendingApp = undefined;
    });
    this.pendingApp = { path, read };
    return read;
  }
  post(route: string, values?: Record<string, unknown>, body: unknown = {}, headers?: Headers, query?: Query) {
    return this.call('POST', apiPath(route, values, query), body, headers);
  }
  put(route: string, values: Record<string, unknown> | undefined, body: unknown, headers?: Headers) {
    return this.call('PUT', apiPath(route, values), body, headers);
  }
  patch(route: string, values?: Record<string, unknown>, body: unknown = {}, headers?: Headers) {
    return this.call('PATCH', apiPath(route, values), body, headers);
  }
  remove(route: string, values?: Record<string, unknown>, body?: unknown, headers?: Headers) {
    return this.call('DELETE', apiPath(route, values), body, headers);
  }
}
