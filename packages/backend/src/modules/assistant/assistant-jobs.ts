import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { portNotice } from '../docker/published-ports';
import { installedResult } from '../agent-access/app-ports';
import { hideSecretLines } from '../agent-access/agent-secrets';
import type { Secrets } from './assistant-secrets';
import { isPower, powerActions } from './assistant-power';
import { powerRequest } from './assistant-host';
import { isRecord } from '@/common/values';
import type { AgentApi } from '../agent-access/agent-api';

const routes: Record<string, string> = {
  restart_server: '/host-updates/restart',
  install_orbis_update: '/host-updates/status',
  check_system_updates: '/host-updates/packages/job',
  install_system_updates: '/host-updates/packages/job',
};
const backsUp = 'back_up_to_memory_lane';
const putsBack = 'memory_lane_restore_app';
/** The name a job is followed by. Putting an app back runs through the general action tool. */
export const jobTool = (tool: string, input: Record<string, unknown>) => (tool === 'run_orbis_action' && input.action === putsBack ? putsBack : tool);
export const hostJob = (tool: string) => isPower(tool) || Object.hasOwn(routes, tool) || tool === backsUp || tool === putsBack;

async function laneStatus(api: AgentApi, tool: string, id: string) {
  const lane = await api.get('/system-backups/history').catch(() => null);
  const job = isRecord(lane) ? lane[tool === putsBack ? 'restore' : 'run'] : undefined;
  if (!isRecord(job) || job.id !== id || typeof job.status !== 'string') return;
  const message = typeof job.message === 'string' && job.message ? job.message : undefined;
  const finishedAt = job.status !== 'running';
  return { status: finishedAt && job.status !== 'succeeded' ? 'failed' : job.status, phase: message ?? job.status, finishedAt, error: message };
}

export async function jobStatus(api: AgentApi, tool: string, id: string, signal: AbortSignal) {
  if (tool === backsUp || tool === putsBack) return laneStatus(api, tool, id);
  const power = isPower(tool) && tool !== 'restart_server' ? powerActions[tool] : undefined;
  const response = await (power ? powerRequest(undefined, signal) : api.get(routes[tool] as string)).catch(() => null);
  if (!isRecord(response) || !isRecord(response.job)) return;
  const job = [response.job, response.job.lastUpdate].find((j) => isRecord(j) && j.id === id);
  if (!isRecord(job) || typeof job.state !== 'string') return;
  if (power && job.action !== power.action) return;
  if (power && job.state === 'accepted' && typeof job.createdAt === 'number' && Date.now() / 1000 - job.createdAt > 300)
    return {
      status: 'unconfirmed',
      phase: 'unconfirmed',
      finishedAt: true,
      error: 'The Host accepted the request but has not confirmed its outcome.',
    };
  const done = job.state === 'complete';
  const failed = ['failed', 'interrupted', 'rolled-back', 'rolled_back', 'cancelled'].includes(job.state) || (!done && Boolean(job.finishedAt));
  return {
    status: done ? 'succeeded' : failed ? 'failed' : job.state,
    phase: typeof job.phase === 'string' ? job.phase : job.state,
    finishedAt: done || failed,
    error: typeof job.message === 'string' ? job.message : undefined,
  };
}

export async function taskResult(
  api: () => AgentApi,
  tool: string,
  id: string,
  task: TaskRecord | NonNullable<Awaited<ReturnType<typeof jobStatus>>>,
  secrets?: Secrets,
  ready?: (app: string) => Promise<boolean | undefined>,
) {
  let text = task.error;
  if (task.status === 'succeeded' && 'appUrn' in task && (tool === 'install_app' || task.portChanges?.length)) {
    try {
      text = (await installedResult(api(), task)) || text;
    } catch {
      text = task.portChanges?.map((change) => portNotice(change, task.displayName ?? task.appUrn, task.action)).join(' ') || text;
    }
  }
  let result = text || `Task ${id} ${task.status}.`;
  if (task.status === 'succeeded' && tool === 'install_app' && 'appUrn' in task && ready && (await ready(task.appUrn).catch(() => false)) === false)
    result += ' The app was installed but its web service is not ready yet. Check app_places before setup.';
  return hideSecretLines(secrets?.mask(result, true) ?? result).slice(0, 4000);
}
