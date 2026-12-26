import type { AppEmbeddingCheck } from './app-opening';

export async function checkAppEntrance(url: string, path: unknown, signal: AbortSignal): Promise<AppEmbeddingCheck> {
  const unavailable = { status: 'unknown', reason: 'window-unavailable' } as const;
  if (typeof path !== 'string' || !/^\/\.well-known\/orbis-frame-[a-f0-9]{24}$/.test(path) || new URL(url).protocol !== 'https:') return unavailable;
  for (const delay of [0, 300, 700, 1200]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (signal.aborted) break;
    try {
      const response = await fetch(new URL(path, url), { method: 'HEAD', credentials: 'include', redirect: 'error', cache: 'no-store', signal });
      const reason = response.headers.get('X-Orbis-Window');
      if (response.status === 204 && reason === 'ready') return { status: 'not-blocked-by-headers', reason: 'window-ready' };
      if (reason === 'redirect' || reason === 'authentication-required') return { status: 'unknown', reason };
      if (reason === 'unreachable') return unavailable;
    } catch {
      if (signal.aborted) break;
    }
  }
  return unavailable;
}

export async function checkBrowserConnection(url: string, signal: AbortSignal): Promise<AppEmbeddingCheck> {
  try {
    await fetch(url, { method: 'HEAD', mode: 'no-cors', referrerPolicy: 'no-referrer', credentials: 'omit', cache: 'no-store', signal });
    return { status: 'not-blocked-by-headers', reason: 'browser-connected' };
  } catch {
    return { status: 'unknown', reason: 'window-unavailable' };
  }
}

export async function enterLocalWindow(parent: string, grant: unknown, signal: AbortSignal): Promise<AppEmbeddingCheck> {
  const unavailable = { status: 'unknown', reason: 'entrance-unavailable' } as const;
  if (!grant || typeof grant !== 'object' || !('port' in grant) || !('ticket' in grant)) return unavailable;
  const { port, ticket } = grant;
  if (
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 21000 ||
    port > 21999 ||
    typeof ticket !== 'string' ||
    !/^[a-f0-9]{64}$/.test(ticket)
  )
    return unavailable;
  const entrance = new URL(parent);
  if (Number(entrance.port) === port) return unavailable;
  entrance.port = String(port);
  const endpoint = new URL('/.well-known/orbis-window', entrance);
  const options = {
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
  } as const;
  try {
    const result = await fetch(endpoint, { ...options, method: 'POST', body: ticket });
    if (result.status === 403) return { status: 'blocked', reason: 'local-operator' };
    if (result.status !== 204) return unavailable;
    const confirmed = await fetch(endpoint, { ...options, method: 'HEAD' });
    if ([403, 421].includes(confirmed.status))
      return { status: 'blocked', reason: confirmed.status === 421 ? 'address-rejected' : 'access-rejected' };
    if (confirmed.status === 422) return { status: 'blocked', reason: 'mixed-content' };
    if (confirmed.status === 502) return { status: 'unknown', reason: 'unreachable' };
    if (confirmed.status !== 204) return unavailable;
    entrance.pathname = '/.well-known/orbis-window/open';
    return { status: 'not-blocked-by-headers', reason: 'local-window', frameUrl: entrance.href };
  } catch {
    return unavailable;
  }
}
