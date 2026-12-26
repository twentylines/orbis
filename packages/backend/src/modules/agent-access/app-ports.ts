import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { portNotice } from '../docker/published-ports';
import type { AgentApi } from './agent-api';
import { ToolError } from './agent-input';
import type { InstalledApp } from './agent-tools';

export async function installPorts(api: AgentApi, urn: unknown, form: Record<string, unknown>, name: string) {
  const preview = (await api.post?.('/app-lifecycle/:urn/ports', { urn }, form)?.catch(() => undefined)) as
    | { error?: string; notices?: TaskRecord['portChanges']; field?: string }
    | undefined;
  if (preview?.error) throw new ToolError(preview.error);
  const settings = { ...form };
  const rows = (preview?.notices ?? []).map((change) => {
    if ('dns' in change)
      return {
        label: 'Port 53',
        value: `Orbis moves this server’s DNS service aside so ${name} can answer on port 53. It restores the service when the last DNS app is removed.`,
      };
    if (preview?.field) settings[preview.field] = change.to;
    return { label: 'Port change', value: `Port ${change.from} is in use, so ${name} will use ${change.to}.` };
  });
  return { rows, settings };
}

export async function installedResult(api: AgentApi, task: Pick<TaskRecord, 'appUrn' | 'portChanges'>) {
  const { app, info, metadata } = (await api.get('/apps/:urn', { urn: task.appUrn })) as InstalledApp;
  const name = String(info.name);
  const result = (task.portChanges ?? []).map((n) => portNotice(n, name));
  if (app?.status === 'running') {
    const { userSettings } = (await api.call('GET', '/api/app-context', undefined, { 'x-orbis-context': 'desktop' })) as {
      userSettings: Record<string, unknown>;
    };
    const host = String(userSettings.internalIp ?? '');
    const ssl = userSettings.sslPort && userSettings.sslPort !== 443 ? `:${userSettings.sslPort}` : '';
    const address =
      app.openPort && !app.enableAuth && app.port && host
        ? `${info.https ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${app.port}`
        : app.exposedLocal && metadata.localSubdomain && userSettings.localDomain
          ? `https://${metadata.localSubdomain}.${userSettings.localDomain}${ssl}`
          : app.exposed && app.domain
            ? `https://${app.domain}${ssl}`
            : undefined;
    const suffix = typeof info.url_suffix === 'string' && /^\/(?!\/)/.test(info.url_suffix) ? info.url_suffix : '/';
    result.unshift(address && !info.no_gui ? `${name} is running at ${address}${suffix}` : `${name} is running.`);
  }
  return result.join(' ');
}
