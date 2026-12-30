import type { Request } from 'express';
import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Header, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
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

const rightNames = { files: 'files', publishThemes: 'publish-themes', appOperations: 'app-operations', serverCommands: 'server-commands' } as const;
const rightsSchema = type({
  'files?': 'boolean',
  'publishThemes?': 'boolean',
  'appOperations?': 'boolean',
  'serverCommands?': 'boolean',
  'password?': '1 <= string <= 1024',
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

  /** Allowing more takes the password, like connecting. Taking it back does not. */
  @Put(':id/rights')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async allow(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const userId = requirePerson(request);
    const given = rightsSchema(body);
    if (given instanceof type.errors) throw new BadRequestException('Enter your password to allow this.');
    const chosen = (Object.keys(rightNames) as (keyof typeof rightNames)[]).filter((key) => given[key] !== undefined);
    const field = chosen[0];
    if (!field || chosen.length !== 1) throw new BadRequestException('Choose one permission.');
    const allow = given[field] === true;
    if (allow) {
      if (!given.password) throw new BadRequestException('Enter your password to allow this.');
      await this.auth.verifySensitiveAction(userId, given.password, given.totpCode);
    } else if (given.password !== undefined || given.totpCode !== undefined)
      throw new BadRequestException('No password is needed to remove a permission.');
    await this.keys.allow(userId, id, rightNames[field], allow);
    return { [field]: allow };
  }

  @Delete(':id')
  async disconnect(@Req() request: Request, @Param('id') id: string) {
    await this.keys.remove(requirePerson(request), id);
    return { removed: true };
  }
}
