import { interruptible } from '@/common/interruptible';
import { isIPv4 } from 'node:net';
import { localDestinations, secureAccessOrigin } from '@runtipi/common/schemas/addresses';
import type { TaskRecord } from '@runtipi/common/schemas';
import { isRecord } from '@/common/values';
import type { AgentApi } from './agent-api';
import { hidePaths } from './agent-secrets';
import type { InstalledApp } from './agent-tools';

type Settings = {
  internalIp?: string;
  listenIp?: string;
  port?: number;
  sslPort?: number;
  localDomain?: string;
  domain?: string;
  guestDashboard?: boolean;
};
type Destination = { label: string; url: string };

function address({ label, url }: Destination, reachable: boolean | null = null) {
  const where =
    label === 'Tailscale'
      ? 'On the same tailnet, including away from home'
      : label === 'Domain'
        ? 'Where this domain resolves and the server is reachable'
        : label === 'Local domain'
          ? 'On the local network with private DNS and a trusted certificate'
          : 'On the local network';
  return { label, url: hidePaths(url), where, reachable };
}

export function serverAddresses(settings: Settings, access?: unknown) {
  const { internalIp, listenIp, port, sslPort, localDomain, domain } = settings;
  const result = [];
  const host = listenIp && listenIp !== '0.0.0.0' ? listenIp : internalIp;
  if (host && isIPv4(host) && host !== '0.0.0.0' && port && port > 0 && port <= 65535)
    result.push(address({ label: 'LAN address', url: new URL(`http://${host}:${port}`).href }));
  const local = secureAccessOrigin(localDomain, sslPort);
  const own = domain !== 'example.com' && secureAccessOrigin(domain, sslPort);
  if (local) result.push(address({ label: 'Local domain', url: local }));
  if (own && own !== local) result.push(address({ label: 'Domain', url: own }));
  if (isRecord(access) && access.state === 'connected' && access.dashboard === 'ready' && typeof access.dashboardUrl === 'string')
    result.push(address({ label: 'Tailscale', url: access.dashboardUrl }, true));
  return result;
}

export async function desktopContext(api: AgentApi) {
  const context = await api.call('GET', '/api/app-context', undefined, { 'x-orbis-context': 'desktop' });
  return context as { userSettings: Settings & Record<string, unknown>; user: Record<string, unknown> };
}

const tailscaleStates: Record<string, string> = {
  connected: 'Installed and connected.',
  'not-installed': 'Not installed. tailscale_setup installs it.',
  disconnected: 'Installed, but switched off.',
  'needs-login': 'Installed, but nobody signed in yet.',
  'needs-approval': 'Installed. The tailnet still has to approve this server.',
  'key-expired': 'Installed, but the sign-in has expired.',
  connecting: 'Installed and connecting.',
};

function tailscaleStatus(access: unknown) {
  const value = isRecord(access) ? access : {};
  const known = typeof value.state === 'string' ? tailscaleStates[value.state] : undefined;
  if (!known)
    return { summary: value.nativeInstalled === true ? 'Installed, but it does not answer.' : 'Orbis could not read the state of Tailscale.' };
  const connected = value.state === 'connected';
  const node = isRecord(value.nativeNode) ? value.nativeNode : {};
  return {
    summary: known,
    installed: value.state !== 'not-installed',
    connected,
    ...(connected && {
      device: node.hostname,
      ips: node.addresses,
      dashboard: value.dashboardUrl ?? value.dashboard,
      signInExpires: value.keyExpiresAt,
    }),
  };
}

export async function serverNetwork(api: AgentApi) {
  const [{ userSettings }, platform] = await Promise.all([desktopContext(api), api.get('/system/platform-access').catch(() => null)]);
  const addresses = serverAddresses(userSettings, platform);
  const local = addresses.find((a) => a.label === 'Local domain');
  return {
    internalIp: userSettings.internalIp,
    listenIp: userSettings.listenIp,
    addresses,
    tailscale: tailscaleStatus(platform),
    https: local
      ? {
          address: local.url,
          certificate: '/api/system/certificate',
          next: 'Point the local name at this server in private DNS, trust the Orbis public certificate on each device, then open this HTTPS address. There is no separate switch.',
        }
      : { next: 'Set localDomain and sslPort with set_server_settings, then open HTTPS setup in Settings.' },
  };
}

export const privateRoutes = (api: AgentApi) =>
  interruptible(AbortSignal.timeout(1500), () => api.get('/system/platform-access/apps')).catch(() => null);

export async function appNetwork(api: AgentApi) {
  const [context, access] = await Promise.all([desktopContext(api).catch(() => null), privateRoutes(api)]);
  return { settings: context?.userSettings ?? {}, routes: isRecord(access) && isRecord(access.apps) ? access.apps : {} };
}

export async function appContext(api: AgentApi) {
  const [network, history] = await Promise.all([appNetwork(api), api.get('/tasks').catch(() => null)]);
  const tasks = new Map<string, TaskRecord>();
  if (isRecord(history) && Array.isArray(history.tasks))
    for (const task of history.tasks as TaskRecord[]) if (!task.server && !tasks.has(task.appUrn)) tasks.set(task.appUrn, task);
  return { ...network, tasks };
}

export const stoppedOnRequest = 'It was stopped on request. It did not crash.';

export function appStatus({ app, info, metadata }: InstalledApp, context: Awaited<ReturnType<typeof appContext>>) {
  if (!app) return { addresses: [] };
  const urn = String(info.urn);
  const route = context.routes[urn];
  const running = app.status === 'running';
  const configured = info.no_gui ? [] : localDestinations(app, info, metadata, context.settings).map((item) => address(item, running ? null : false));
  const addresses = app.pendingRestart ? [] : [...configured];
  if (running && !info.no_gui && isRecord(route) && route.state === 'ready' && typeof route.url === 'string')
    addresses.push(address({ label: 'Tailscale', url: route.url }, true));
  const task = context.tasks.get(urn);
  const current = task && Date.parse(task.createdAt) >= Number(app.createdAt ?? 0) * (Number(app.createdAt) < 1e12 ? 1000 : 1);
  return {
    addresses,
    ...(app.pendingRestart === true && { configuredAddresses: configured, pendingRestart: true }),
    ...(isRecord(route) && typeof route.reason === 'string' && { tailscaleReason: route.reason }),
    ...(info.no_gui === true && { webInterface: false }),
    ...(current &&
      task &&
      (!running || task.error || !task.finishedAt) && {
        lastTask: { id: task.id, action: task.action, status: task.status, at: task.updatedAt, error: task.error && hidePaths(task.error) },
      }),
    ...(!running && {
      reason:
        current && task?.action === 'stop' && task.status === 'succeeded'
          ? stoppedOnRequest
          : 'The cause is unknown. The last task, if shown, is evidence only.',
    }),
  };
}
