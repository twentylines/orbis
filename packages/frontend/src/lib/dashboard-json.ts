import { dashboardFetch } from './dashboard-session-transport';

type JsonRequest = {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  timeout?: number;
  /** It arrives even when the page is left right after it was sent. */
  keepalive?: boolean;
  /** The revision this change began with. The server refuses it when something newer was saved. */
  ifMatch?: string | undefined;
};

/** A same-origin request with an optional JSON body, which makes it a POST unless a method says otherwise. */
export function jsonInit({ method, body, signal, timeout, keepalive, ifMatch }: JsonRequest): RequestInit {
  const signals = [...(signal ? [signal] : []), ...(timeout ? [AbortSignal.timeout(timeout)] : [])];
  return {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    credentials: 'same-origin',
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    ...(keepalive && { keepalive }),
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json', ...(ifMatch && { 'If-Match': `"${ifMatch}"` }) }, body: JSON.stringify(body) }),
  };
}

/** An API request that is never cached and never follows a redirect. */
export const sendJson = (url: string, request: JsonRequest = {}) =>
  dashboardFetch(url, { ...jsonInit(request), cache: 'no-store', redirect: 'error' });

type JsonExchange = JsonRequest & {
  /** Explains a refusal to the person. */
  refused: (response: Response) => Error | Promise<Error>;
  /** Replaces the error of an answer that is no JSON or longer than `limit` bytes. */
  unreadable?: string;
  limit?: number;
};
export async function requestJson(url: string, { refused, unreadable, limit, ...request }: JsonExchange): Promise<unknown> {
  const response = await sendJson(url, request);
  if (!response.ok) throw await refused(response);
  try {
    return await (limit ? readBoundedJson(response, limit) : response.json());
  } catch (error) {
    throw unreadable ? new Error(unreadable) : error;
  }
}

/** The server says what is wrong in words for people. Only when it says nothing, `otherwise` does. */
export async function refusal(response: Response, otherwise = 'Orbis did not answer. Try again.') {
  const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
  const message = typeof body?.message === 'string' && /\s/.test(body.message) ? body.message : otherwise;
  return Object.assign(new Error(message), { status: response.status });
}

export async function readJson<T>(url: string, signal: AbortSignal, failure: string, cache?: RequestCache): Promise<T> {
  const response = await dashboardFetch(url, { credentials: 'same-origin', signal, cache });
  if (!response.ok) throw new Error(failure);
  return response.json();
}

/** Reads a response without trusting its size. A proxy can answer with anything. */
export async function readBoundedText(response: Response, limit: number, tooLarge = 'The response is too large.') {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('The response is empty.');
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > limit) throw new Error(tooLarge);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function readBoundedJson(response: Response, limit: number): Promise<unknown> {
  return JSON.parse(await readBoundedText(response, limit));
}
