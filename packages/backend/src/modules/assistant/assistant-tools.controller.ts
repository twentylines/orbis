import { fileContent } from './assistant-file-tools';
import { parsed } from './assistant-runner';
import { isAppTool } from './assistant-apps';
import { pairedTool } from './assistant-peer';
import { dialogs, dialog } from './assistant-dialog';
import { isPower, powerPlan } from './assistant-power';
import { isRecord } from '@/common/values';
import { BadRequestException, Body, Controller, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AgentApi } from '../agent-access/agent-api';
import { checkInput, ToolError } from '../agent-access/agent-input';
import { resultText } from '../agent-access/result-text';
import { hidePaths, hideSecretLines, hideSecretsDeep } from '../agent-access/agent-secrets';
import { conversationKeys } from '../agent-access/conversation-keys';
import { McpService, MCP_VERSIONS } from '../agent-access/mcp.service';
import { catalogue, publication, target, save } from './assistant-catalogue';
import { UserRepository } from '../user/user.repository';
import { isReview } from './assistant-appearance';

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
        const send = (text: string, isError = false) => {
          if (!isError && (name === 'read_file' || name === 'read_app_file')) {
            const media = parsed(text);
            if (isRecord(media) && typeof media.mime === 'string' && typeof media.data === 'string')
              return response.status(200).json({ jsonrpc: '2.0', id: body.id, result: fileContent(media.mime, media.data) });
          }
          return response.status(200).json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }], isError } });
        };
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
      reply.result.tools = catalogue(reply.result.tools, (await this.users.getFirstOperator())?.id === agent.userId);
    }
    return reply ? response.status(200).json(reply) : response.status(202).end();
  }
}
