import { appNetworkChange } from '@/api-client/sdk.gen';

const PATIENCE = 180_000;
const PROBES = 3;

export const networkFields = ['domain', 'localDomain', 'internalIp', 'listenIp', 'port', 'sslPort', 'forwardAuthUrl', 'trustedProxyIps'] as const;

export const isNetworkField = (field: string) => (networkFields as readonly string[]).includes(field);

type Address = { domain: string; localDomain: string; listenIp: string; port: number; sslPort: number };

/** Where this page is found once the settings changed, or nothing if it stays where it is. */
export function originAfter({ protocol, hostname, port, origin }: Location, before: Address, after: Address) {
  const secure = protocol === 'https:';
  const own = secure ? before.sslPort : before.port;
  const current = Number(port) || (secure ? 443 : 80);
  const target = new URL(origin);
  if (hostname === before.localDomain) target.hostname = after.localDomain;
  else if (hostname === before.domain) target.hostname = after.domain;
  else if (after.listenIp !== before.listenIp && /^[\d.]+$/.test(hostname) && !/^(0|127)\./.test(after.listenIp)) target.hostname = after.listenIp;
  if (current === own) target.port = String(secure ? after.sslPort : after.port);
  return target.origin === origin ? null : target.origin;
}

/** How the change goes, as far as this address says. An empty one is that of this page. */
const ask = (id: string, baseUrl: string, signal: AbortSignal) =>
  appNetworkChange({
    path: { id },
    ...(baseUrl && { baseUrl, credentials: 'omit' as const }),
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  }).then(
    ({ data }) => data,
    () => undefined,
  );

let following = 0;
export const networkIsChanging = () => following > 0;

/** Waits until the change is over. Returns the address to open now, or nothing if this one still works. */
export async function followNetworkChange(id: string, next: string | null, signal: AbortSignal, pause = 1000) {
  following++;
  try {
    return await follow(id, next, signal, pause);
  } finally {
    following--;
  }
}

async function follow(id: string, next: string | null, signal: AbortSignal, pause: number): Promise<string | null> {
  const end = Date.now() + PATIENCE;
  let stays = 0;
  while (Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, pause));
    signal.throwIfAborted();
    const [here, there] = await Promise.all([ask(id, '', signal), next ? ask(id, next, signal) : undefined]);
    const undone = [here, there].find((change) => change?.state === 'undone');
    if (undone) throw new Error(undone.reason ?? 'The change did not work, so the old settings are back.');
    if (there?.state === 'complete') return next;
    if (here?.state !== 'complete') continue;
    // The new address may not be known everywhere yet, and this one still works.
    if (!next || ++stays >= PROBES) return null;
  }
  // A browser says nothing about an address whose certificate it does not know.
  if (next) return next;
  throw new Error('Orbis no longer answers at this address. On the server, see where it listens with: sudo orbis network');
}
