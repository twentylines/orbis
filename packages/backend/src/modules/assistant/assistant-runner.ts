import { currentUpdate } from '@/common/update-gate';
import { setTimeout as delay } from 'node:timers/promises';
import { isRecord, sameJson } from '@/common/values';
import type { AssistantAction } from '@runtipi/common/schemas/assistant';
import type { LoggerService } from '@/core/logger/logger.service';
import type { TasksService } from '../tasks/tasks.service';
import type { McpService } from '../agent-access/mcp.service';
import { AgentApi } from '../agent-access/agent-api';
import { ToolError } from '../agent-access/agent-input';
import { planOf } from '../agent-access/agent-effects';
import { resultText } from '../agent-access/result-text';
import { hidePaths, hideSecretLines, hideSecretsDeep } from '../agent-access/agent-secrets';
import { startedAsTask } from '../agent-access/agent-tools';
import { auditCommand } from './assistant-command';
import { isAppTool, type AppTools } from './assistant-apps';
import { isPower, sendPower } from './assistant-power';
import { applied, isReview } from './assistant-appearance';
import { draftOf } from './assistant-text';
import { hostJob, jobTool } from './assistant-jobs';
import type { Suggestion } from './assistant-store';
import type { Secrets } from './assistant-secrets';

export function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function previewResult(text: string, limit: number) {
  const value = parsed(text);
  return value === undefined ? text.slice(0, limit) : resultText(value, limit);
}
export class AssistantRunner {
  constructor(
    private readonly mcp: McpService,
    private readonly logger: LoggerService,
    private readonly tasks: TasksService,
    private readonly apps: () => AppTools,
  ) {}

  api(port: number, userId: number) {
    return new AgentApi(port, userId, { name: 'Assistant', rights: [] }, (text) => text);
  }

  async backup(userId: number, action: AssistantAction, suggestion: Suggestion, port: number, save: () => Promise<void>, signal: AbortSignal) {
    const input = { app: suggestion.input.app };
    const confirmed = await planOf('back_up_app', input, this.api(port, userId));
    if (!sameJson(confirmed.targets, suggestion.plan.targets) || suggestion.stop)
      throw new ToolError('The installation changed. Nothing was removed.');
    const result = await this.mcp.run('back_up_app', input, {
      userId,
      name: 'Assistant',
      access: 'full',
      rights: [],
      port,
      confirmed,
      signal,
    });
    const value = parsed(result.content[0]?.text ?? '');
    if (result.isError || !isRecord(value) || typeof value.task !== 'string')
      throw new ToolError('The safety backup could not start. Nothing was removed.');
    action.progress = { id: value.task, status: 'running', phase: 'backup' };
    await save();
    const end = Date.now() + 30 * 60_000;
    while (!suggestion.stop && Date.now() < end && !signal.aborted) {
      const task = (await this.tasks.read()).tasks.find((t) => t.id === value.task && t.appUrn === input.app);
      if (task?.finishedAt) {
        if (task.status === 'succeeded') return;
        throw new ToolError(`The safety backup failed. ${task.error ?? task.status}`);
      }
      await delay(1000, undefined, { signal });
    }
    throw new ToolError('The safety backup did not finish. Nothing was removed.');
  }

  async start(
    userId: number,
    port: number,
    action: AssistantAction,
    suggestion: Suggestion,
    secrets: Secrets,
    signal: AbortSignal,
    fullControl: () => Promise<boolean>,
    dashboard?: import('../agent-access/agent-tickets').DashboardSession,
    client = 'Assistant',
  ) {
    if (signal.aborted || currentUpdate()) throw new ToolError('The server is changing or the request stopped.');
    const { tool, input, plan } = suggestion;
    const api = this.api(port, userId);
    if (action.appearance && isReview(tool)) {
      if (!(await fullControl())) throw new ToolError('Full access has ended.');
      const local = new AgentApi(port, userId, { name: 'Assistant', rights: [], fullControl }, (text) => text);
      const id = input.id;
      if (tool === 'activate_theme') await local.put('/themes/mine', {}, { theme: id === 'orbis' ? null : id });
      else if (tool === 'install_theme') await local.post('/themes/drafts/:id/approve', { id }, action.appearance);
      else await local.post('/widgets/drafts/:id/approve', { id }, { digest: action.appearance.digest });
      action.state = (await applied(action, api)) ? 'done' : 'unsure';
      action.result = action.state === 'done' ? 'Applied.' : 'Check the result in Orbis.';
    } else if (tool === 'save_theme_draft') {
      const value = await api.post('/themes/drafts', {}, { ...input, ownDraft: true });
      action.result = JSON.stringify(secrets.clean(value));
      action.state = 'done';
    } else if (isAppTool(tool)) {
      const run = () => this.apps().run(tool, secrets.resolve(tool, input), api, secrets, signal, plan);
      const value = tool === 'run_on_server' ? await auditCommand(this.logger, userId, client, input, run) : await run();
      action.state =
        isRecord(value) && 'uncertain' in value && value.uncertain
          ? 'unsure'
          : isRecord(value) && 'exit' in value && typeof value.exit === 'number' && value.exit !== 0
            ? 'failed'
            : 'done';
      action.result = JSON.stringify(secrets.clean(value, input.app ? String(input.app) : undefined));
    } else {
      const answer = isPower(tool)
        ? await sendPower(tool, input.plan, signal)
        : await this.mcp.run(tool, input, {
            userId,
            name: 'Assistant',
            access: 'full',
            rights: [],
            port,
            confirmed: plan,
            signal,
            dashboard,
            secrets,
          });
      action.state = answer.isError ? 'failed' : 'done';
      const raw = answer.content.map(({ text }) => text).join('\n');
      const value = parsed(raw);
      action.result = value === undefined ? hideSecretLines(raw).slice(0, 4000) : resultText(hideSecretsDeep(value, hidePaths), 4000);
      if (!answer.isError && isRecord(value) && value.verified === false) action.state = 'unsure';
      const draft = answer.isError ? undefined : draftOf(tool, value);
      if (draft) return draft;
      if (!answer.isError && (hostJob(jobTool(tool, input)) || raw.includes(startedAsTask))) {
        const taskId = isRecord(value) ? (hostJob(jobTool(tool, input)) ? value.jobId : value.task) : undefined;
        if (typeof taskId !== 'string') throw new ToolError('Orbis did not return a task number. Check the task centre.');
        action.state = 'running';
        action.isTask = true;
        suggestion.task = taskId;
        if (isPower(tool)) {
          action.progress = { id: taskId, status: 'accepted' };
          action.result = 'The Host accepted the request. Waiting for confirmation.';
        }
        if (suggestion.stop) throw new ToolError('Stopped following this job. It may still be running.');
      }
    }
  }
}
