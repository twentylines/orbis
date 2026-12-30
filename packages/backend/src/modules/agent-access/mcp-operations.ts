import { attachments } from '../assistant/assistant-attachments';
import { pairingId } from '../cluster/cluster-certificate';
import { FileChannel } from '../assistant/assistant-file-channel';
import { filePlan, isFileTool } from '../assistant/assistant-file-tools';
import { HostProblem } from '../assistant/assistant-host';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type Dockerode from 'dockerode';
import { ConfigurationService } from '@/core/config/configuration.service';
import { isRecord, UUID_V4 } from '@/common/values';
import { AppTools, appTitles, appTools, isRead } from '../assistant/assistant-apps';
import { type PeerPlan, type PeerResult, servers } from '../assistant/assistant-peer';
import { Secrets } from '../assistant/assistant-secrets';
import { ClusterStateService } from '../cluster/cluster-state.service';
import { DOCKERODE } from '../docker/docker.module';
import type { AgentApi } from './agent-api';
import { checkInput, ToolError } from './agent-input';
import { hideSecretLines } from './agent-secrets';
import { agentTools, type Tool } from './agent-tools';
import type { Agent } from './mcp.service';

type Input = Record<string, unknown>;
const remote = [
  'list_apps',
  'get_app',
  'get_app_logs',
  'install_app',
  'change_app_settings',
  'list_app_backups',
  'control_app',
  'back_up_app',
  'update_app',
  'reset_app',
  'restore_app_backup',
  'uninstall_app',
] as const;
const server = { type: 'string', maxLength: 64, pattern: '\\S', description: 'Paired server id from list_servers.' } as const;
const definitions = {
  ...appTools,
  list_servers: { description: 'List paired servers and their current assistant permissions.', input: {}, required: [] },
  paired_app: {
    description:
      'Run a listed app tool on another server. Use its usual inputs in arguments. Changes require target permission all. Follow with paired_result.',
    input: { server, tool: { type: 'string', enum: remote }, arguments: { type: 'object' } },
    required: ['server', 'tool', 'arguments'],
  },
  paired_result: {
    description: 'Check a paired operation started by this connection.',
    input: { server, id: { type: 'string' } },
    required: ['server', 'id'],
  },
} satisfies typeof appTools;

const reads = new Set([
  'offer_download',
  'list_server_files',
  'read_file',
  'list_servers',
  'paired_result',
  'list_app_files',
  'app_places',
  'read_app_file',
]);
export const operationTools: Record<string, Tool> = Object.fromEntries(
  Object.entries(definitions).map(([name, definition]) => [
    name,
    {
      ...definition,
      required: name === 'run_on_server' ? ['command'] : definition.required,
      description: definition.description
        .replace('Cookies stay with this app.', 'Local requests do not retain cookies.')
        .replace('Only stdin may contain secret references.', 'Do not submit credentials or secret references.'),
      input:
        name === 'run_on_server'
          ? { ...definition.input, access: { type: 'string', enum: ['read', 'repair'] } }
          : { ...definition.input, ...(Object.hasOwn(appTools, name) ? { server } : {}) },
      access: isFileTool(name) && name !== 'save_file' ? 'view' : 'full',
      right: isFileTool(name) ? 'files' : name === 'run_on_server' ? 'server-commands' : 'app-operations',
      title: appTitles[name] ?? name.replaceAll('_', ' '),
      outside: true,
      prepares: reads.has(name),
      destructive: !reads.has(name),
      run: async (input, context) => {
        if (!context.operate) throw new ToolError('This operation is unavailable.');
        return context.operate(name, name === 'run_on_server' ? { access: 'read', reason: 'Inspect the server', ...input } : input);
      },
    } satisfies Tool,
  ]),
);

function redact(value: unknown): unknown {
  if (typeof value === 'string') return hideSecretLines(value).replace(/\{\{secret:[\w-]+\}\}/g, '[hidden]');
  if (Array.isArray(value)) return value.map(redact);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]));
}

@Injectable()
export class McpOperations {
  private readonly pending = new Map<string, { connection: string; server: string; expires: number }>();
  constructor(
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    private readonly config: ConfigurationService,
    private readonly cluster: ClusterStateService,
  ) {}

  async run(name: string, input: Input, agent: Agent, api: AgentApi) {
    if (name === 'run_on_server' && input.access === 'root') throw new ToolError('Only Ask Orbis can approve root commands.');
    const right = name === 'list_servers' && agent.rights.includes('files') ? 'files' : operationTools[name]?.right;
    const connection = agent.connectionId;
    const check = async () => {
      if (right === 'files' && connection && (await agent.fileAccess?.()) && (name !== 'save_file' || (await agent.fullControl?.('files')))) return;
      if (!right || !connection || agent.access !== 'full' || !agent.rights.includes(right) || !(await agent.fullControl?.(right)))
        throw new ToolError('Check the connection and its permissions in Settings > Integrations > Permissions.');
    };
    await check();
    if (!connection) throw new ToolError('Connect this app again.');
    const secrets = new Secrets();
    const serialized = JSON.stringify(input);
    if (serialized.includes('{{secret:') || JSON.stringify(secrets.clean(input)) !== serialized)
      throw new ToolError('Keep credentials out of MCP. Use Ask Orbis for private values.');
    if (name === 'list_servers') return servers(this.cluster);
    const { server, ...args } = input;
    if (isFileTool(name)) {
      const signal = AbortSignal.any([agent.signal ?? new AbortController().signal, AbortSignal.timeout(15 * 60000)]);
      const files = attachments(this.config);
      const ctx = { api, signal, files, docker: this.docker, root: this.config.get('directories').appDataDir };
      const state = typeof server === 'string' ? await this.cluster.read() : undefined;
      const target = state?.peers.find((p) => p.id === server);
      if (server && !target) throw new ToolError('Choose one paired server by id.');
      const peer = target && state ? { id: target.id, pairing: pairingId(state.id, target.id, target.secret), confirmed: false } : undefined;
      await filePlan(name, args, api, target?.name);
      await check();
      const result = await new FileChannel(this.cluster).run(ctx, name, args, undefined, peer);
      await check();
      if (name === 'offer_download' && agent.origin && agent.fileAccess) {
        const url = files.link(agent.userId, String(result.id), agent.origin, { current: agent.fileAccess });
        return { ...result, url: agent.origin + url };
      }
      return result;
    }
    if (typeof server === 'string') {
      const peer = (await this.cluster.read()).peers.find((p) => p.id === server);
      if (!peer) throw new ToolError('Choose one paired server by id.');
      for (const [id, job] of this.pending) if (job.expires <= Date.now()) this.pending.delete(id);
      if (name === 'paired_result') {
        const id = String(args.id);
        const job = this.pending.get(id);
        if (!job || job.connection !== connection || job.server !== server) throw new ToolError('Unknown paired operation.');
        const result = await this.cluster.exchange<PeerResult>(peer, { action: 'assistant', op: 'status', id });
        return redact(secrets.clean(result));
      }
      const tool = name === 'paired_app' ? String(args.tool) : name;
      const standard = agentTools[tool];
      const values = name === 'paired_app' && standard ? checkInput(args.arguments, standard.input ?? {}, standard.required) : args;
      if (this.pending.size >= 256) throw new ToolError('Too many paired operations. Try again later.');
      const plan = await this.cluster.exchange<PeerPlan>(peer, {
        action: 'assistant',
        op: 'plan',
        id: randomUUID(),
        conversation: connection,
        actor: agent.userId,
        tool,
        input: values,
      });
      if ('error' in plan) throw new ToolError('The paired server refused the operation. Check the app and incoming assistant permission.');
      if ('read' in plan) return redact(secrets.clean(plan.read));
      const { card, access } = plan;
      if (this.pending.has(card.id) || !UUID_V4.test(card.id) || card.state !== 'waiting' || card.approval?.tool !== tool || !card.approval.revision)
        throw new ToolError('Invalid paired review.');
      if (access !== 'all' || plan.personal || plan.requiresConfirmation !== false) {
        await this.cluster.exchange(peer, { action: 'assistant', op: 'stop', id: card.id });
        throw new ToolError('Confirm this change through Ask Orbis on the paired server.');
      }
      await check();
      this.pending.set(card.id, { connection, server, expires: Date.now() + 3 * 3600_000 });
      const result = await this.cluster
        .exchange<PeerResult>(peer, { action: 'assistant', op: 'execute', id: card.id, revision: card.approval.revision, confirmed: false })
        .catch(() => ({ state: 'unsure' }));
      return { server, id: card.id, result: redact(secrets.clean(result)) };
    }
    const apps = new AppTools(this.docker, this.config.get('directories').appDataDir, this.config.get('internalIp'), this.config.get('userSettings'));
    const stop = agent.signal ?? new AbortController().signal;
    const signal = name === 'run_on_server' ? stop : AbortSignal.any([stop, AbortSignal.timeout(130000)]);
    const plan = isRead(name, args) ? undefined : await apps.plan(name, args, api, signal);
    await check();
    try {
      return redact(secrets.clean(await apps.run(name, args, api, secrets, signal, plan)));
    } catch (error) {
      if (error instanceof HostProblem) throw new ToolError(hideSecretLines(error.message));
      throw error;
    }
  }
}
