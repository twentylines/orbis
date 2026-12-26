import { currentUpdate } from '@/common/update-gate';
import { isRecord } from '@/common/values';
import { ToolError } from '../agent-access/agent-input';
import type { ClusterStateService } from '../cluster/cluster-state.service';
import type { Suggestion } from './assistant-store';
import { powerRequest } from './assistant-host';
import { jobStatus } from './assistant-jobs';
import type { AgentApi } from '../agent-access/agent-api';

export const interrupts = (tool: string) => ['restart_orbis', 'restart_server', 'install_orbis_update'].includes(tool);
export async function healthy(port: number, tool?: string) {
  if (currentUpdate()) return false;
  try {
    if (tool === 'restart_orbis' && !(await restartSettled())) return false;
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    const body: unknown = await response.json();
    return response.ok && isRecord(body) && body.status === 'ok';
  } catch {
    return false;
  }
}

async function restartSettled() {
  const response = await powerRequest(undefined, AbortSignal.timeout(5000));
  if (!isRecord(response)) return false;
  const { job } = response;
  if (job !== null) {
    if (!isRecord(job)) return false;
    const stale = job.state === 'accepted' && typeof job.createdAt === 'number' && Date.now() / 1000 - job.createdAt > 300;
    if (!stale && !['complete', 'failed', 'unconfirmed'].includes(String(job.state))) return false;
  }
  return true;
}

export class AssistantRollout {
  constructor(private readonly state: ClusterStateService) {}
  async reserve(id: string, suggestion: Suggestion, api: AgentApi, port: number) {
    if (!interrupts(suggestion.tool)) return;
    const wait = () => new ToolError('Wait for the previous restart or Orbis update to finish and the server to be healthy again.');
    const previous = (await this.state.read()).rollout;
    if (previous) {
      const restart = previous.tool === 'restart_orbis';
      const pending = restart && previous.at && Date.now() - previous.at < 30000;
      if (previous.peer && previous.pairing) {
        const result = await this.state
          .send(previous.peer, { action: 'assistant', op: 'peek', id: previous.id, tool: previous.tool }, previous.pairing)
          .catch(() => null);
        if (
          !isRecord(result) ||
          (!['done', 'failed', 'declined'].includes(String(result.state)) && !(restart && !pending && result.settled === true))
        )
          throw wait();
      } else if (restart) {
        if (pending || !(await healthy(port, previous.tool))) throw wait();
      } else {
        if (!previous.task) throw wait();
        const job = await jobStatus(api, previous.tool, previous.task, AbortSignal.timeout(5000));
        if (!job?.finishedAt || job.status === 'unconfirmed' || !(await healthy(port))) throw wait();
      }
    }
    await this.state.transaction((state) => {
      if (state.rollout && (state.rollout.id !== previous?.id || state.rollout.task !== previous.task)) throw wait();
      state.rollout = {
        id,
        at: suggestion.tool === 'restart_orbis' ? Date.now() : undefined,
        tool: suggestion.tool,
        peer: suggestion.remote?.id,
        pairing: suggestion.remote?.pairing,
        task: typeof suggestion.input.plan === 'string' ? suggestion.input.plan : undefined,
      };
    });
  }
  async task(id: string, task: string) {
    await this.state.transaction((state) => {
      if (state.rollout?.id === id) state.rollout.task = task;
    });
  }
  async finish(id: string) {
    await this.state.transaction((state) => {
      if (state.rollout?.id === id) delete state.rollout;
    });
  }
}
