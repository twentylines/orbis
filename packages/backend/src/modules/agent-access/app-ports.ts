import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { appNetwork, appStatus } from './addresses';
import { portNotice } from '../docker/published-ports';
import type { AgentApi } from './agent-api';
import { ToolError } from './agent-input';
import type { InstalledApp } from './agent-tools';

export async function installPorts(api: AgentApi, urn: unknown, form: Record<string, unknown>, name: string) {
  const preview = (await api.post?.('/app-lifecycle/:urn/ports', { urn }, form)?.catch(() => undefined)) as
    | { error?: string; notices?: TaskRecord['portChanges']; changes?: Record<string, number> }
    | undefined;
  if (preview?.error) throw new ToolError(preview.error);
  const settings = { ...form, ...preview?.changes };
  const rows = (preview?.notices ?? []).map((change) => {
    if ('dns' in change)
      return {
        label: 'Port 53',
        value: `${name} will answer on port 53 at this server’s network addresses. The server’s own DNS settings stay unchanged.`,
      };
    return { label: 'Port change', value: `Port ${change.from} is in use, so ${name} will use ${change.to}.` };
  });
  return { rows, settings };
}

export async function installedResult(api: AgentApi, task: Pick<TaskRecord, 'appUrn' | 'portChanges'> & { action?: string }) {
  const { app, info, metadata } = (await api.get('/apps/:urn', { urn: task.appUrn })) as InstalledApp;
  const name = String(info.name);
  const result = (task.portChanges ?? []).map((n) => portNotice(n, name, task.action));
  if (app?.status === 'running') {
    const state = appStatus({ app, info, metadata }, { ...(await appNetwork(api)), tasks: new Map() });
    const address = state.addresses[0]?.url;
    result.unshift(address ? `${name} is running at ${address}` : `${name} is running.`);
  }
  return result.join(' ');
}
