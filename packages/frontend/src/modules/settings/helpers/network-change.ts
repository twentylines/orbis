import { appNetworkChange } from '@/api-client/sdk.gen';

const PATIENCE = 120_000;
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

const answers = (origin: string, signal: AbortSignal) =>
  fetch(`${origin}/api/health`, {
    mode: 'no-cors',
    cache: 'no-store',
    credentials: 'omit',
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  }).then(
    () => true,
    () => false,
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
  let arrived = 0;
  let complete = 0;
  while (Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, pause));
    signal.throwIfAborted();
    const { data } = await appNetworkChange({ path: { id }, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) }).catch(() => ({
      data: undefined,
    }));
    if (data?.state === 'undone') throw new Error(data.reason ?? 'The change did not work, so the old settings are back.');
    if (data?.state === 'running') continue;
    if (data) complete++;
    if (!next && data) return null;
    if (!next) continue;
    if (await answers(next, signal)) arrived++;
    // While the old address says nothing, the change could still be taken back.
    if (arrived && (data || arrived >= PROBES)) return next;
    if (complete >= PROBES) return null;
  }
  if (next) return next;
  throw new Error('Orbis no longer answers at this address. On the server, see where it listens with: sudo orbis network');
}
