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
