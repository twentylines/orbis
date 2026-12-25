import { appNetworkChange } from '@/api-client/sdk.gen';

const PATIENCE = 180_000;
const UNREADABLE = 20_000;
const PROBES = 3;

export const networkFields = ['domain', 'localDomain', 'internalIp', 'listenIp', 'port', 'sslPort', 'forwardAuthUrl', 'trustedProxyIps'] as const;

export const isNetworkField = (field: string) => (networkFields as readonly string[]).includes(field);

type Address = { domain: string; localDomain: string; listenIp: string; port: number; sslPort: number };

/** Where this page is found once the settings changed, or nothing if it stays where it is. */
export function originAfter({ protocol, hostname, port, origin }: Location, before: Address, after: Address, tailnetAddress: string | null = null) {
  if (hostname.endsWith('.ts.net')) {
    const moved = tailnetAddress && new URL(tailnetAddress);
    return moved && moved.hostname === hostname && moved.origin !== origin ? moved.origin : null;
  }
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

type Following = {
  id: string;
  tailnetAddress: string | null;
  /** Where this page will be found, or nothing if it stays. */
  moved: (tailnetAddress: string | null) => string | null;
  /** Hears of a new address this page cannot read, and of nothing once it can. */
  onUnreadable: (address: string | null) => void;
  signal: AbortSignal;
  pause?: number;
  now?: () => number;
};

/** Waits until the change is over. Returns the address to open now, or nothing if this one still works. */
export async function followNetworkChange(change: Following) {
  following++;
  try {
    return await follow(change);
  } finally {
    following--;
    change.onUnreadable(null);
  }
}

async function follow({ id, tailnetAddress, moved, onUnreadable, signal, pause = 1000, now = Date.now }: Following): Promise<string | null> {
  let heard = now();
  let stays = 0;
  let unexplained = 0;
  let next = moved(tailnetAddress);
  while (next || now() - heard < PATIENCE) {
    await new Promise((resolve) => setTimeout(resolve, pause));
    signal.throwIfAborted();
    const [here, there] = await Promise.all([ask(id, '', signal), next ? ask(id, next, signal) : undefined]);
    signal.throwIfAborted();
    if (here || there) {
      heard = now();
      onUnreadable(null);
    } else if (next && now() - heard >= UNREADABLE) onUnreadable(next);
    if (here?.state === 'undone' || there?.state === 'undone') {
      // Only this address knows who asks, and tells them why. It may need a moment to come back.
      if (!here && ++unexplained < PROBES) continue;
      throw new Error(here?.reason ?? 'The change did not work, so the old settings are back.');
    }
    if (there?.state === 'complete') return next;
    next = moved(here?.tailnetAddress ?? there?.tailnetAddress ?? tailnetAddress);
    if (here?.state !== 'complete') continue;
    // The new address may not be known everywhere yet, and this one still works.
    if (!next || ++stays >= PROBES) return null;
  }
  throw new Error('Orbis no longer answers at this address. On the server, see where it listens with: sudo orbis network');
}
