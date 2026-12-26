import { isRecord } from '@/common/values';
import type { AppUrn } from '@runtipi/common/types';
import { readHostSocket } from '../system/host-socket';
import { isIP } from 'node:net';

type Binding = { host?: boolean; service?: string; target?: string; port: number; address: string; protocol: string; end?: number };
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
export function publishedPorts(compose: unknown): Binding[] {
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
    }
    for (const entry of entries) {
      const match =
        !isRecord(entry) && /^(?:(?:(\[[^\]]+\]|\$\{[^{}]+\}|[^:]+):)?(\d+(?:-\d+)?):)?(\d+(?:-\d+)?)(?:\/(tcp|udp))?$/.exec(String(entry));
      const value = isRecord(entry) ? entry : match ? { host_ip: match[1], published: match[2], target: match[3], protocol: match[4] } : undefined;
      if (!value) continue;
      const address = host ? '' : String(value.host_ip ?? '').replace(/^\[|\]$/g, '');
      const protocol = String(value.protocol ?? 'tcp');
      const [port = 0, end = port] = String(host ? value.target : value.published)
        .split('-')
        .map(Number);
      if (!Number.isInteger(port) || !Number.isInteger(end) || port < 1 || end > 65535 || end < port || !['udp', 'tcp'].includes(protocol)) continue;
      ports.push({ port, end, address, protocol, host, service: name, target: String(value.target) });
    }
  }
  return ports;
}

export function overlaps(a: Binding, b: Binding) {
  if (a.protocol !== b.protocol || b.port > (a.end ?? a.port) || a.port > (b.end ?? b.port)) return false;
  const canonical = (ip: string) => (isIP(ip) === 6 ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip);
  const x = canonical(a.address);
  const y = canonical(b.address);
  if (!x || !y || x === y || x === '::' || y === '::') return true;
  return isIP(x) === 4 && isIP(y) === 4 && (x === '0.0.0.0' || y === '0.0.0.0');
}

export function own(urn: AppUrn, listener: Listener) {
  const { owner } = listener;
  if (!owner || owner.project !== urn.replace(':', '_')) return false;
  const [name, store] = urn.split(':');
  return owner.app ? owner.app === urn : owner.managed || owner.folder?.endsWith(`/apps/${store}/${name}`);
}

export function portConflict(urn: AppUrn, ports: Binding[], listeners: Listener[]) {
  const hits = listeners.filter((l) => !own(urn, l) && ports.some((p) => !(p.host && l.port === 53) && overlaps(p, l)));
  return { holder: hits.find((l) => !l.stub) ?? hits[0] };
}

export function nextPort(port: number, ports: Binding[], listeners: Listener[]) {
  if (fixed.has(port)) return;
  const used = new Set(listeners.map((l) => l.port));
  const ranges = [...ports, ...listeners.filter((l) => l.end && l.end > l.port)];
  for (let i = 1; i < 64512; i++) {
    const next = 1024 + ((Math.max(port, 1023) - 1024 + i) % 64512);
    if (!fixed.has(next) && !used.has(next) && !ranges.some((p) => next >= p.port && next <= (p.end ?? p.port))) return next;
  }
}

export class PortBusy extends Error {}
export type Network = { listeners: Listener[]; addresses: string[] };
export const dnsLabel = 'io.orbis.dns-addresses';
export async function listeners(): Promise<Network | undefined> {
  return readHostSocket(
    process.env.ORBIS_HOST_SOCKET,
    '/v1/listeners',
    (value) => {
      if (!isRecord(value) || !Array.isArray(value.listeners)) return;
      const addresses = Array.isArray(value.addresses) ? value.addresses.filter((ip): ip is string => typeof ip === 'string' && !!isIP(ip)) : [];
      return {
        addresses,
        listeners: value.listeners.filter(
          (l) => isRecord(l) && Number.isInteger(l.port) && typeof l.address === 'string' && typeof l.protocol === 'string',
        ) as Listener[],
      };
    },
    () => undefined,
  ).catch(() => undefined);
}

export async function reason(holder: Listener, lookup: (app: AppUrn) => Promise<string | undefined>) {
  const app = holder.owner?.app;
  const name = app && /^[\w-]+:[\w-]+$/.test(app) ? await lookup(app as AppUrn).catch(() => undefined) : undefined;
  const program = holder.stub ? 'the DNS service of this server' : name || holder.owner?.program || holder.program;
  return program ? `Port ${holder.port} is used by ${program}.` : `Port ${holder.port} is already in use.`;
}

export function portNotice(notice: PortNotice, name: string, action = 'install') {
  const when = action === 'install' ? 'At installation' : 'During that task';
  return 'dns' in notice
    ? `${when}, ${name} was assigned DNS on this server’s network addresses.`
    : `${when}, port ${notice.from} was in use, so ${name} was assigned port ${notice.to}.`;
}

export const claims = new Map<string, { urn: AppUrn; ports: Listener[]; notices: PortNotice[] }>();
export function releasePorts(id?: string) {
  if (!id) return [];
  const pending = claims.get(id);
  claims.delete(id);
  return pending?.notices ?? [];
}
