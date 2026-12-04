const SESSION_STORAGE_KEY = 'orbis.dashboard.authorization.v1';
const SESSION_TRANSPORT_HEADER = 'x-orbis-session-transport';
const SESSION_RESPONSE_HEADER = 'x-orbis-session-authorization';
const SESSION_TRANSPORT = 'authorization-v1';
const SESSION_ISSUERS = new Set(['/api/auth/login', '/api/auth/register', '/api/auth/verify-totp', '/api/auth/passkeys/login/verify']);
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
      if (!requested || !response.ok || response.redirected || !response.url) return response;
      const returned = dashboardApi(response.url);
      if (requested.href !== returned?.href || request.method !== 'POST') return response;
      if (requested.pathname === '/api/auth/logout') save();
      if (SESSION_ISSUERS.has(requested.pathname) && request.headers.get(SESSION_TRANSPORT_HEADER) === SESSION_TRANSPORT) {
        const authorization = response.headers.get(SESSION_RESPONSE_HEADER);
        if (authorization && AUTHORIZATION.test(authorization)) save(authorization);
      }
      return response;
    },
  };
}
