import { observeSuspension } from './suspension';

const SESSION_STORAGE_KEY = 'orbis.dashboard.authorization.v1';
const SESSION_TRANSPORT_HEADER = 'x-orbis-session-transport';
const SESSION_RESPONSE_HEADER = 'x-orbis-session-authorization';
const SESSION_TRANSPORT = 'authorization-v1';
const SESSION_ISSUERS = new Set(['/api/auth/login', '/api/auth/register', '/api/auth/verify-totp', '/api/auth/passkeys/login/verify']);
const SESSION_REMOVALS = new Set(['POST /api/auth/logout', 'POST /api/auth/passkeys/remove', 'PATCH /api/auth/password', 'PATCH /api/auth/username']);
const AUTHORIZATION = /^OrbisSession [a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/;

type SessionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function createDashboardSessionTransport(origin: string, storage: () => SessionStorage) {
  let memory: string | undefined;
  let storageFailed = false;
  const dashboardApi = (value: string) => {
    const url = new URL(value);
    return url.origin === origin && (url.pathname === '/api' || url.pathname.startsWith('/api/')) ? url : undefined;
  };

  const get = () => {
    if (storageFailed) return memory;
    try {
      const stored = storage().getItem(SESSION_STORAGE_KEY);
      memory = stored && AUTHORIZATION.test(stored) ? stored : undefined;
    } catch {
      // The authenticated network session is still usable when storage is unavailable.
      storageFailed = true;
    }
    return memory;
  };

  const save = (authorization?: string) => {
    memory = authorization;
    try {
      if (authorization) storage().setItem(SESSION_STORAGE_KEY, authorization);
      else storage().removeItem(SESSION_STORAGE_KEY);
    } catch {
      // This tab keeps the in-memory credential for the current page.
      storageFailed = true;
    }
  };

  return {
    hasAuthorization: () => get() !== undefined,
    canRestore: () => get() !== undefined && !storageFailed,
    request(request: Request) {
      const url = dashboardApi(request.url);
      if (!url) {
        if (!/^OrbisSession(?:\s|$)/i.test(request.headers.get('authorization') ?? '')) return request;
        const headers = new Headers(request.headers);
        headers.delete('authorization');
        return new Request(request, { headers });
      }
      const headers = new Headers(request.headers);
      const issuing = request.method === 'POST' && SESSION_ISSUERS.has(url.pathname);
      const authorization = get();
      if (issuing) headers.set(SESSION_TRANSPORT_HEADER, SESSION_TRANSPORT);
      if (authorization && !headers.has('authorization')) headers.set('authorization', authorization);
      return issuing || authorization ? new Request(request, { headers, redirect: 'error' }) : request;
    },
    response(request: Request, response: Response) {
      const requested = dashboardApi(request.url);
      if (requested) observeSuspension(response);
      if (!requested || !response.ok || response.redirected || !response.url) return response;
      const returned = dashboardApi(response.url);
      if (requested.href !== returned?.href) return response;
      if (SESSION_REMOVALS.has(`${request.method} ${requested.pathname}`) && get() === request.headers.get('authorization')) save();
      if (
        request.method === 'POST' &&
        SESSION_ISSUERS.has(requested.pathname) &&
        request.headers.get(SESSION_TRANSPORT_HEADER) === SESSION_TRANSPORT
      ) {
        const authorization = response.headers.get(SESSION_RESPONSE_HEADER);
        if (authorization && AUTHORIZATION.test(authorization)) save(authorization);
      }
      return response;
    },
  };
}

let browserSession: { origin: string; transport: ReturnType<typeof createDashboardSessionTransport> } | undefined;

function currentTransport() {
  if (typeof window === 'undefined' || !window.location?.origin || window.location.origin === 'null') return undefined;
  const { origin } = window.location;
  if (browserSession?.origin !== origin) {
    browserSession = { origin, transport: createDashboardSessionTransport(origin, () => window.localStorage) };
  }
  return browserSession.transport;
}

export function canRestoreDashboardSession() {
  return currentTransport()?.canRestore() === true;
}

export function prepareDashboardRequest(request: Request) {
  return currentTransport()?.request(request) ?? request;
}

export function hasDashboardSessionAuthorization() {
  return currentTransport()?.hasAuthorization() === true;
}

export function watchDashboardSession(changed: () => void) {
  const stored = (event: StorageEvent) => {
    if (event.key === SESSION_STORAGE_KEY && event.newValue) changed();
  };
  window.addEventListener('storage', stored);
  return () => window.removeEventListener('storage', stored);
}

export function observeDashboardResponse(request: Request, response: Response) {
  return currentTransport()?.response(request, response) ?? response;
}

export async function dashboardFetch(input: RequestInfo | URL, init?: RequestInit, fetcher = globalThis.fetch) {
  const transport = currentTransport();
  if (!transport) return fetcher(input, init);
  const url = input instanceof Request ? input : new URL(String(input), window.location.href || window.location.origin);
  // Keep the original arguments for unprivileged traffic. In particular, public
  // assets and pre-authentication probes retain their existing cache settings.
  const request = input instanceof Request && !init ? input : new Request(url, init);
  const prepared = transport.request(request);
  const response = prepared === request && !(input instanceof Request && init) ? await fetcher(input, init) : await fetcher(prepared);
  return transport.response(prepared, response);
}

export function authorizeDashboardUpload(upload: XMLHttpRequest, method: string, path: string) {
  const transport = currentTransport();
  if (!transport) return;
  const request = new Request(new URL(path, window.location.origin), { method });
  const authorization = transport.request(request).headers.get('authorization');
  if (authorization) upload.setRequestHeader('Authorization', authorization);
}
