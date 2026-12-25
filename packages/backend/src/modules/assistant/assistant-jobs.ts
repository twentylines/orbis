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
export const hostJob = (tool: string) => isPower(tool) || Object.hasOwn(routes, tool);
export async function jobStatus(api: AgentApi, tool: string, id: string, signal: AbortSignal) {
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
