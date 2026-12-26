import { isIPv4 } from 'node:net';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { appNetwork, appStatus } from './addresses';
import { portNotice } from '../docker/published-ports';
import type { AgentApi } from './agent-api';
import type { Effect } from './agent-effects';
import { ToolError } from './agent-input';
import type { InstalledApp } from './agent-tools';

export async function installPorts(api: AgentApi, urn: unknown, form: Record<string, unknown>, name: string) {
  const preview = (await api.post?.('/app-lifecycle/:urn/ports', { urn }, form)?.catch(() => undefined)) as
    | { previous?: { names: string[]; revision: string }; error?: string; notices?: TaskRecord['portChanges']; changes?: Record<string, number> }
    | undefined;
  if (preview?.error) throw new ToolError(preview.error);
  const settings = { ...form, ...preview?.changes };
  const rows = (preview?.notices ?? []).map((change): Effect => {
    if ('dns' in change)
      return {
        label: 'Port 53',
        value: `${name} will answer on port 53 at this server’s network addresses. The server’s own DNS settings stay unchanged.`,
      };
    return { label: 'Port change', value: `Port ${change.from} is in use, so ${name} will use ${change.to}.` };
  });
  if (preview?.previous) {
    const { names } = preview.previous;
    const parts = names.length === 1 ? '1 leftover part' : `${names.length} leftover parts`;
    rows.unshift({ label: 'Clean-up', value: `Removes ${parts} of an earlier install. Your data stays.`, names });
  }
  return { rows, settings, ...(preview?.previous && { previous: preview.previous.revision }) };
}

export async function installedResult(api: AgentApi, task: Pick<TaskRecord, 'appUrn' | 'portChanges'> & { action?: string }) {
  const { app, info, metadata } = (await api.get('/apps/:urn', { urn: task.appUrn })) as InstalledApp;
  const name = String(info.name);
  const result = (task.portChanges ?? []).map((n) => portNotice(n, name, task.action));
  if (app?.status === 'running') {
    const network = await appNetwork(api);
    const state = appStatus({ app, info, metadata }, { ...network, tasks: new Map() });
    const ip = network.settings.internalIp;
    if (task.action === 'install' && task.portChanges?.some((change) => 'dns' in change) && ip && isIPv4(ip))
      result.push(`For DNS, set devices on this network to use ${ip} on port 53. Their DNS settings have not changed.`);
    const address = state.addresses[0]?.url;
    result.unshift(address ? `${name} is running at ${address}` : `${name} is running.`);
  }
  return result.join(' ');
}
