import { getRequestOrigin } from '../auth/auth.guard';
import { type Request, type Response } from 'express';
import { All, Body, Controller, Post, Req, Res } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { AgentKeysService } from './agent-keys.service';
import { conversationKeys } from './conversation-keys';
import { MCP_VERSIONS, McpService } from './mcp.service';

const problem = (code: number, message: string) => ({ jsonrpc: '2.0', id: null, error: { code, message } });

@Controller('mcp')
export class McpController {
  constructor(
    private readonly keys: AgentKeysService,
    private readonly mcp: McpService,
  ) {}

  @Post()
  @ApiExcludeEndpoint()
  async message(@Req() request: Request, @Res() response: Response, @Body() body: unknown) {
    response.setHeader('Cache-Control', 'no-store');
    const answering = conversationKeys.find(request.headers.authorization);
    const agent = answering ?? (await this.keys.verify(request.headers.authorization));
    if (!agent || (answering && !(await this.keys.isOperator(answering.userId)))) {
      response.setHeader('WWW-Authenticate', 'Bearer realm="Orbis"');
      response.status(401).json(problem(-32001, 'This key is not valid any more. Connect the app again in Orbis, under Settings, Integrations.'));
      return;
    }
    const version = request.headers['mcp-protocol-version'];
    if (version !== undefined && !MCP_VERSIONS.includes(String(version))) {
      response.status(400).json(problem(-32000, `Orbis supports the MCP versions ${MCP_VERSIONS.join(', ')}.`));
      return;
    }
    const stop = new AbortController();
    response.once('close', () => stop.abort());
    if (response.destroyed) stop.abort();
    const signal = answering?.signal ? AbortSignal.any([answering.signal, stop.signal]) : stop.signal;
    const reply = await this.mcp.handle(body, { ...agent, origin: getRequestOrigin(request), signal, port: request.socket.localPort ?? 3000 });
    if (reply) response.status(200).json(reply);
    else response.status(202).end();
  }

  @All()
  @ApiExcludeEndpoint()
  other(@Res() response: Response) {
    response.setHeader('Allow', 'POST');
    response.status(405).json(problem(-32000, 'Send MCP messages with POST.'));
  }
}
