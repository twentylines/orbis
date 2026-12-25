import type { Request } from 'express';
import { Body, Controller, Delete, ForbiddenException, Get, Header, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { type } from 'arktype';
import { createArkDto } from 'nestjs-arktype';
import { AuthGuard } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { AgentKeysService } from './agent-keys.service';
import { AGENT_ACCESS } from './agent-tools';

const connectSchema = type({
  name: type('string.trim').to('1 <= string <= 40'),
  access: type.enumerated(...AGENT_ACCESS),
  days: '30 | 90 | 365',
  password: 'string <= 1024',
  'totpCode?': 'string <= 16',
}).onUndeclaredKey('reject');

class ConnectAgentDto extends createArkDto(connectSchema, { name: 'ConnectAgentDto', input: true }) {}

/** Only a person signed in through the dashboard can hand out access, never an AI app itself. */
export function requirePerson(request: Request, purpose = 'connect AI apps') {
  if (request.authMethod !== 'session' || !request.dashboardSessionId || request.user?.operator !== true)
    throw new ForbiddenException(`Sign in to Orbis as an operator to ${purpose}.`);
  return request.user.id;
}

@Controller('agent-access')
@UseGuards(AuthGuard)
export class AgentAccessController {
  constructor(
    private readonly keys: AgentKeysService,
    private readonly auth: AuthService,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: Request) {
    return { apps: await this.keys.list(requirePerson(request)) };
  }

  @Post()
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async connect(@Req() request: Request, @Body() body: ConnectAgentDto) {
    const { name, access, days, password, totpCode } = body as typeof connectSchema.infer;
    const user = await this.auth.verifySensitiveAction(requirePerson(request), password, totpCode);
    return this.keys.create(user, name, access, days);
  }

  @Delete(':id')
  async disconnect(@Req() request: Request, @Param('id') id: string) {
    await this.keys.remove(requirePerson(request), id);
    return { removed: true };
  }
}
