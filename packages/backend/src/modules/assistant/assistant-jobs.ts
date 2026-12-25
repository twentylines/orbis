import { isRecord } from '@/common/values';
import type { AgentApi } from '../agent-access/agent-api';

const routes: Record<string, string> = {
  restart_server: '/host-updates/restart',
  install_orbis_update: '/host-updates/status',
  check_system_updates: '/host-updates/packages/job',
  install_system_updates: '/host-updates/packages/job',
};
export const hostJob = (tool: string) => Object.hasOwn(routes, tool);
export async function jobStatus(api: AgentApi, tool: string, id: string) {
  const response = await api.get(routes[tool] as string).catch(() => null);
  if (!isRecord(response) || !isRecord(response.job)) return;
  const job = [response.job, response.job.lastUpdate].find((j) => isRecord(j) && j.id === id);
  if (!isRecord(job) || typeof job.state !== 'string') return;
  const done = job.state === 'complete';
  const failed = ['failed', 'interrupted', 'rolled-back', 'rolled_back', 'cancelled'].includes(job.state) || (!done && Boolean(job.finishedAt));
  return {
    status: done ? 'succeeded' : failed ? 'failed' : job.state,
    phase: typeof job.phase === 'string' ? job.phase : job.state,
    finishedAt: done || failed,
    error: typeof job.message === 'string' ? job.message : undefined,
  };
}
