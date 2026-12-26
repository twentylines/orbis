import { currentUpdate } from '@/common/update-gate';
import { isRecord } from '@/common/values';
import { ToolError } from '../agent-access/agent-input';
import type { ClusterStateService } from '../cluster/cluster-state.service';
import type { Suggestion } from './assistant-store';
import { jobStatus } from './assistant-jobs';
import type { AgentApi } from '../agent-access/agent-api';

export const interrupts = (tool: string) => ['restart_orbis', 'restart_server', 'install_orbis_update'].includes(tool);
export async function healthy(port: number) {
  if (currentUpdate()) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    const body: unknown = await response.json();
    return response.ok && isRecord(body) && body.status === 'ok';
  } catch {
    return false;
  }
}

export class AssistantRollout {
  constructor(private readonly state: ClusterStateService) {}
  async reserve(id: string, suggestion: Suggestion, api: AgentApi, port: number) {
    if (!interrupts(suggestion.tool)) return;
    const wait = () => new ToolError('Wait for the previous restart or Orbis update to finish and the server to be healthy again.');
    const previous = (await this.state.read()).rollout;
    if (previous) {
      if (previous.peer && previous.pairing) {
        const result = await this.state.ask(previous.peer, { action: 'assistant', op: 'peek', id: previous.id }, previous.pairing).catch(() => null);
        if (!result?.signed || !isRecord(result.answer) || !['done', 'failed'].includes(String(result.answer.state))) throw wait();
      } else {
        if (!previous.task) throw wait();
        const job = await jobStatus(api, previous.tool, previous.task, AbortSignal.timeout(5000));
        if (!job?.finishedAt || job.status === 'unconfirmed' || !(await healthy(port))) throw wait();
      }
    }
    await this.state.transaction((state) => {
      if (state.rollout && state.rollout.id !== previous?.id) throw wait();
      state.rollout = {
        id,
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
