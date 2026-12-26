import { isRecord } from '@/common/values';
import type { AppUrn } from '@runtipi/common/types';
import { readHostSocket } from '../system/host-socket';
import { isIP } from 'node:net';

type Binding = { port: number; address: string; protocol: string; end?: number };
export type Listener = Binding & {
  program?: string;
  stub?: boolean;
  owner?: { project?: string; app?: string; folder?: string; managed?: boolean; program: string };
};
export type PortNotice = { from: number; to: number } | { dns: true };
const fixed = new Set([
  20, 21, 22, 25, 53, 67, 68, 69, 88, 110, 123, 137, 138, 139, 143, 161, 162, 389, 445, 465, 500, 514, 546, 547, 587, 636, 853, 993, 995, 1900, 4500,
  5353, 5355,
]);
export function publishedPorts(compose: unknown, declared: number[] = []): Binding[] {
  if (!isRecord(compose) || !isRecord(compose.services)) return [];
  const active = compose['x-orbis-fresh-active-services'];
  const ports: Binding[] = [];
  for (const [name, service] of Object.entries(compose.services)) {
    if (!isRecord(service) || (Array.isArray(active) && !active.includes(name))) continue;
    const host = service.network_mode === 'host';
    const entries = Array.isArray(service.ports) ? [...service.ports] : [];
    if (host) {
      const main = isRecord(service.labels) && service.labels['orbis.web-port'];
      if (Array.isArray(service['x-orbis-host-ports'])) entries.push(...service['x-orbis-host-ports']);
      if (Array.isArray(service.expose)) entries.push(...service.expose);
      if (main) entries.push(main);
      else if (!entries.length) entries.push(...declared);
    }
    for (const entry of entries) {
      const match = !isRecord(entry) && /^(?:(?:(\[[^\]]+\]|[^:]+):)?(\d+(?:-\d+)?):)?(\d+(?:-\d+)?)(?:\/(tcp|udp))?$/.exec(String(entry));
      const value = isRecord(entry) ? entry : match ? { host_ip: match[1], published: match[2], target: match[3], protocol: match[4] } : undefined;
      if (!value) continue;
      const address = host ? '' : String(value.host_ip ?? '').replace(/^\[|\]$/g, '');
      const protocol = String(value.protocol ?? 'tcp');
      const [port = 0, end = port] = String(host ? value.target : value.published)
        .split('-')
        .map(Number);
      if (!Number.isInteger(port) || !Number.isInteger(end) || port < 1 || end > 65535 || end < port || !['udp', 'tcp'].includes(protocol)) continue;
      ports.push({ port, end, address, protocol });
    }
  }
  return ports;
}

export function overlaps(a: Binding, b: Binding) {
  if (a.protocol !== b.protocol || b.port > (a.end ?? a.port) || a.port > (b.end ?? b.port)) return false;
  if (!a.address || !b.address || a.address === b.address) return true;
  const family = isIP(a.address);
  return family === isIP(b.address) && [a.address, b.address].includes(family === 6 ? '::' : '0.0.0.0');
}

export function own(urn: AppUrn, listener: Listener) {
  const { owner } = listener;
  if (!owner || owner.project !== urn.replace(':', '_')) return false;
  const [name, store] = urn.split(':');
  return owner.app ? owner.app === urn : owner.managed || owner.folder?.endsWith(`/apps/${store}/${name}`);
}

export function portConflict(urn: AppUrn, ports: Binding[], listeners: Listener[]) {
  const hits = listeners.filter((l) => !own(urn, l) && ports.some((p) => overlaps(p, l)));
  const dns = hits.some((l) => l.stub) && listeners.filter((l) => l.port === 53).every((l) => l.stub);
  return { dns, holder: hits.find((l) => !l.stub) ?? (dns ? undefined : hits[0]) };
}

export function nextPort(port: number, ports: Binding[], listeners: Listener[]) {
  if (fixed.has(port)) return;
  const used = new Set(listeners.map((l) => l.port));
  const ranges = [...ports, ...listeners.filter((l) => l.end && l.end > l.port)];
  for (let i = 1; i < 64512; i++) {
    const next = 1024 + ((port - 1024 + i) % 64512);
    if (!fixed.has(next) && !used.has(next) && !ranges.some((p) => next >= p.port && next <= (p.end ?? p.port))) return next;
  }
}

export const listeners = () =>
  readHostSocket(
    process.env.ORBIS_HOST_SOCKET,
    '/v1/listeners',
    (value) => {
      if (!isRecord(value) || !Array.isArray(value.listeners)) return;
      return value.listeners.filter(
        (l) => isRecord(l) && Number.isInteger(l.port) && typeof l.address === 'string' && typeof l.protocol === 'string',
      ) as Listener[];
    },
    () => undefined,
  ).catch(() => undefined);

export const dnsPort = async (action: 'free' | 'keep' | 'release' | 'status', app?: AppUrn) => {
  const answer = await readHostSocket(
    process.env.ORBIS_HOST_SOCKET,
    '/v1/dns-port',
    (value) => (isRecord(value) && value.ok === true ? value : undefined),
    () => undefined,
    { action, app },
    action === 'status' || action === 'keep' ? 650 : undefined,
  ).catch(() => undefined);
  if (!answer && action === 'free')
    throw new Error('Orbis could not safely free port 53. Check that this server has a working upstream DNS server and try again.');
  return answer;
};

export async function reason(holder: Listener, lookup: (app: AppUrn) => Promise<string | undefined>) {
  const app = holder.owner?.app;
  const name = app && /^[\w-]+:[\w-]+$/.test(app) ? await lookup(app as AppUrn).catch(() => undefined) : undefined;
  const program = holder.stub ? 'the DNS service of this server' : name || holder.owner?.program || holder.program;
  return program ? `Port ${holder.port} is used by ${program}.` : `Port ${holder.port} is already in use.`;
}

export function portNotice(notice: PortNotice, name: string) {
  return 'dns' in notice
    ? `Orbis freed port 53 so ${name} can answer DNS requests.`
    : `Port ${notice.from} was in use, so ${name} uses ${notice.to}.`;
}
export const claims = new Map<AppUrn, { ports: Listener[]; notices: PortNotice[] }>();
export function releasePorts(urn: AppUrn) {
  const pending = claims.get(urn);
  claims.delete(urn);
  return pending?.notices ?? [];
}

export function freedDns(urn: AppUrn) {
  const pending = claims.get(urn) ?? { ports: [], notices: [] };
  if (!pending.notices.some((n) => 'dns' in n)) pending.notices.push({ dns: true });
  claims.set(urn, pending);
}
