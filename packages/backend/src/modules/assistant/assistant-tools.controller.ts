import { isAppTool } from './assistant-apps';
import { pairedTool } from './assistant-peer';
import { dialogs, dialog, describeInside } from './assistant-dialog';
import { isPower, powerActions, powerPlan } from './assistant-power';
import { isRecord } from '@/common/values';
import { BadRequestException, Body, Controller, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AgentApi } from '../agent-access/agent-api';
import { checkInput, objectSchema, ToolError } from '../agent-access/agent-input';
import { resultText } from '../agent-access/result-text';
import { hidePaths, hideSecretLines, hideSecretsDeep } from '../agent-access/agent-secrets';
import { conversationKeys } from '../agent-access/conversation-keys';
import { McpService, MCP_VERSIONS } from '../agent-access/mcp.service';
import { themeTools } from '../agent-access/theme-tools';
import { UserRepository } from '../user/user.repository';
import { isReview, reviews } from './assistant-appearance';

const target = { id: { type: 'string', maxLength: 60, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' } } as const;
const publication = { ...target, version: { type: 'string', enum: ['draft', 'installed'] }, notes: { type: 'string', maxLength: 2000 } } as const;
const save = themeTools.save_theme_draft;
const diagnostics: Record<string, string> = {
  disk_use: 'Raw disk diagnostics, categories and scan progress. For disk or folder questions use show_view source storage directly.',
  disk_overview: 'Devices, partitions, filesystem types, labels, UUIDs and mounts. For space use show_view source storage.',
  get_server: 'IP, HTTPS and diagnostics. For status, hardware or reachability use show_view source server directly.',
};
@Controller('assistant/tools')
export class AssistantToolsController {
  constructor(
    private readonly mcp: McpService,
    private readonly users: UserRepository,
  ) {}
  @Post()
  @ApiExcludeEndpoint()
  async tools(@Req() request: Request, @Res() response: Response, @Body() body: unknown) {
    response.setHeader('Cache-Control', 'no-store');
    const agent = conversationKeys.find(request.headers.authorization);
    if (!agent?.person || !(await this.users.getUserById(agent.userId))?.operator) throw new UnauthorizedException();
    const version = request.headers['mcp-protocol-version'];
    if (version !== undefined && !MCP_VERSIONS.includes(String(version))) throw new BadRequestException();
    const port = request.socket.localPort ?? 3000;
    if (
      isRecord(body) &&
      body.jsonrpc === '2.0' &&
      (typeof body.id === 'string' || typeof body.id === 'number') &&
      body.method === 'tools/call' &&
      isRecord(body.params)
    ) {
      if (body.params.name === 'ask_person' && isRecord(body.params.arguments) && 'tool' in body.params.arguments) {
        const request = body.params.arguments;
        const target = typeof request.tool === 'string' ? request.tool : '';
        if (
          !target ||
          !isRecord(request.arguments) ||
          (Object.hasOwn(dialogs, target) && !isAppTool(target)) ||
          request.options ||
          request.fields ||
          request.forAction
        )
          return response.status(200).json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Choose one action tool with its exact arguments. Leave questions and private inputs separate.' }],
            },
          });
        body.params.name = target;
        body.params.arguments = request.arguments;
      }
      // Older instructions still name it. Presets, schemes and the built-in look are chosen the same way.
      if (body.params.name === 'activate_theme') {
        const { arguments: sent } = body.params;
        body.params.name = 'choose_look';
        body.params.arguments = { look: isRecord(sent) && typeof sent.id === 'string' && sent.id !== 'orbis' ? sent.id : 'default' };
      }
      if (body.params.name === 'run_orbis_action' && isRecord(body.params.arguments)) {
        const { action, body: input, server, ...other } = body.params.arguments;
        if (
          typeof action === 'string' &&
          action.startsWith('tool.') &&
          typeof server === 'string' &&
          !Object.keys(other).length &&
          (input === undefined || isRecord(input))
        ) {
          const target = action.slice(5);
          if (pairedTool(target)) {
            body.params.name = target;
            body.params.arguments = { ...input, server };
          }
        }
      }
      const { name, arguments: args } = body.params;
      const over = typeof name === 'string' ? agent.person.begins?.(name, isRecord(args) ? args : {}) : undefined;
      if (over) response.once('close', over);
      if (
        typeof name === 'string' &&
        (name === 'list_servers' ||
          (isRecord(args) && 'server' in args) ||
          Object.hasOwn(dialogs, name) ||
          isReview(name) ||
          name === 'save_theme_draft' ||
          name === 'publish_theme' ||
          (isPower(name) && name !== 'restart_server'))
      ) {
        const api = new AgentApi(port, agent.userId, { name: 'Assistant', rights: [] }, (message) => message);
        const send = (text: string, isError = false) =>
          response.status(200).json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }], isError } });
        try {
          if (name === 'list_servers' || (name !== 'show_view' && isRecord(args) && 'server' in args)) {
            if (!agent.person.paired) throw new ToolError('Paired servers are unavailable.');
            if (name === 'list_servers' && !(isRecord(args) && 'server' in args)) return send(await agent.person.paired(name, checkInput(args, {})));
            const definition = pairedTool(name);
            if (!definition || !isRecord(args) || typeof args.server !== 'string' || !args.server.trim())
              throw new ToolError('Choose a paired server and supported tool.');
            const { server, ...input } = args;
            return send(await agent.person.paired(name, checkInput(input, definition.input ?? {}, definition.required), server));
          }
          if (Object.hasOwn(dialogs, name) && agent.person.interact) return send(await agent.person.interact(name, dialog(name, args)));
          if (isPower(name)) return send(await agent.person.suggest(name, checkInput(args ?? {}, {}), powerPlan()));
          if (name === 'publish_theme')
            return send(await agent.person.suggest(name, checkInput(args, publication, ['id']), { effects: [], targets: [] }));
          if (isReview(name)) {
            const input = checkInput(args, target, ['id']);
            return send(await agent.person.suggest(name, input, { effects: [], targets: [] }));
          }
          agent.person.countRead?.();
          const input: Record<string, unknown> = { files: {}, ...checkInput(args, save?.input ?? {}) };
          const owner = agent.person as { ownsTheme?: (digest: unknown) => boolean };
          if (input.replaces && !owner.ownsTheme?.(input.replaces)) throw new ToolError('Only continue a draft from this conversation.');
          const saved = await api.post('/themes/drafts', {}, { ...input, ownDraft: true });
          agent.person.used(name, input, saved);
          return send(resultText(hideSecretsDeep(saved, hidePaths)));
        } catch (error) {
          return send(error instanceof ToolError ? hideSecretLines(error.message) : 'Orbis could not review this change.', true);
        }
      }
    }
    const reply = await this.mcp.handle(body, { ...agent, port });
    if (
      isRecord(body) &&
      body.method === 'tools/list' &&
      reply &&
      !Array.isArray(reply) &&
      isRecord(reply.result) &&
      Array.isArray(reply.result.tools)
    ) {
      reply.result.tools.push(...Object.entries(dialogs).map(describeInside));
      reply.result.tools.push({
        name: 'save_theme_draft',
        description:
          'Save a new theme for review. To edit an installed theme, first clone_theme, then send new rules as addCss with onto for that draft and its digest as replaces. Keep its id, author and licence.',
        inputSchema: objectSchema(save?.input ?? {}),
      });
      if ((await this.users.getFirstOperator())?.id === agent.userId)
        reply.result.tools.push({
          name: 'publish_theme',
          description:
            'Only when asked, request approval to publish a theme saved in this conversation. Use draft by default. Without GitHub, prepare a ZIP for the owner.',
          inputSchema: objectSchema(publication, ['id']),
        });
      for (const [name, power] of Object.entries(powerActions))
        if (name !== 'restart_server')
          reply.result.tools.push({
            name,
            title: power.title,
            description: `Ask for a separate confirmation. ${power.effect} ${power.resume} Wait for Orbis to report the outcome.`,
            inputSchema: objectSchema({}),
          });
      for (const [name, title] of Object.entries(reviews))
        if (name !== 'activate_theme')
          reply.result.tools.push({
            name,
            description: `Ask the person to ${title}.${name === 'install_theme' ? ' Then choose_look puts it on.' : ''}`,
            inputSchema: objectSchema(target, ['id']),
          });
      for (const tool of reply.result.tools)
        if (pairedTool(tool.name)) {
          tool.inputSchema.properties = {
            ...tool.inputSchema.properties,
            server: { type: 'string', maxLength: 64, description: 'Paired server name or id. Omit for this server.' },
          };
        }
      reply.result.tools.push({
        name: 'list_servers',
        description: 'List paired servers, addresses, roles, online status, versions and incoming assistant permissions.',
        inputSchema: objectSchema({ server: { type: 'string', maxLength: 64 } }),
      });
      reply.result.tools = reply.result.tools.map(({ name, description, inputSchema }) => ({
        name,
        description: diagnostics[name] ?? description,
        inputSchema,
      }));
    }
    return reply ? response.status(200).json(reply) : response.status(202).end();
  }
}
