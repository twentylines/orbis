import { assistantUploads } from '@runtipi/common/schemas/assistant';
import { ClusterIngress } from '../cluster/cluster-peer.controller';
import { Optional } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { UUID_V4 } from '@/common/values';
import { SESSION_COOKIE_NAME } from '@/common/constants';
import { CacheService } from '@/core/cache/cache.service';
import { prepareTransport, requestStream } from '@/core/sse/session-stream';
import { SSEService } from '@/core/sse/sse.service';
import { Body, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Param, Post, Put, Req, Res, Sse, UseGuards } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { type } from 'arktype';
import type { Request, Response } from 'express';
import { createArkDto } from 'nestjs-arktype';
import { requirePerson } from '../agent-access/agent-access.controller';
import { AuthGuard } from '../auth/auth.guard';
import { AssistantService } from './assistant.service';

const modes = "'ask' | 'auto' | 'full' | 'unattended'" as const;
class AssistantModeDto extends createArkDto(type({ mode: modes }).onUndeclaredKey('reject'), { name: 'AssistantModeDto' }) {}
class AssistantFullDto extends createArkDto(type({ allow: 'boolean' }).onUndeclaredKey('reject'), { name: 'AssistantFullDto' }) {}
class AssistantRootDto extends createArkDto(
  type({ allow: 'boolean', 'password?': '1 <= string <= 1024', 'totpCode?': 'string <= 16' }).onUndeclaredKey('reject'),
  { name: 'AssistantRootDto' },
) {}
const selection = {
  'mode?': modes,
  'conversation?': UUID_V4,
  'model?': '1 <= string <= 128',
  'effort?': '1 <= string <= 128',
  'speed?': '1 <= string <= 128',
  program: 'string <= 80',
} as const;
class PrepareAssistantDto extends createArkDto(type(selection).onUndeclaredKey('reject'), { name: 'PrepareAssistantDto' }) {}
const askSchema = type({
  ...selection,
  text: type('string.trim').to('string <= 8000'),
  'files?': type(UUID_V4).array().atMostLength(assistantUploads.most),
  'context?': type({ action: '1 <= string <= 300', 'app?': 'string <= 200', 'taskId?': 'string <= 128', 'page?': 'string <= 300' }),
}).onUndeclaredKey('reject');
class AskAssistantDto extends createArkDto(askSchema, { name: 'AskAssistantDto', input: true }) {}
class AssistantSettingsDto extends createArkDto(type({ enabled: 'boolean' }).onUndeclaredKey('reject'), { name: 'AssistantSettingsDto' }) {}
class DecideAssistantActionDto extends createArkDto(type({ confirm: 'boolean', 'always?': 'boolean' }).onUndeclaredKey('reject'), {
  name: 'DecideAssistantActionDto',
}) {}

class ReviewedAssistantActionDto extends createArkDto(type({ confirm: 'boolean', 'claim?': UUID_V4 }).onUndeclaredKey('reject'), {
  name: 'ReviewedAssistantActionDto',
}) {}
class ClaimAssistantReviewDto extends createArkDto(type({ 'claim?': UUID_V4 }).onUndeclaredKey('reject'), { name: 'ClaimAssistantReviewDto' }) {}

class ChooseAssistantProgramDto extends createArkDto(type({ program: 'string <= 80', use: 'boolean' }).onUndeclaredKey('reject'), {
  name: 'ChooseAssistantProgramDto',
}) {}

const kind = "'claude' | 'codex'" as const;
class ManageAssistantDto extends createArkDto(type({ program: kind, action: "'install' | 'update' | 'remove'" }).onUndeclaredKey('reject'), {
  name: 'ManageAssistantDto',
}) {}
class LoginAssistantDto extends createArkDto(type({ program: kind }).onUndeclaredKey('reject'), { name: 'LoginAssistantDto' }) {}
class FinishAssistantDto extends createArkDto(type({ id: UUID_V4, 'code?': '1 <= string <= 4096', 'cancel?': 'boolean' }).onUndeclaredKey('reject'), {
  name: 'FinishAssistantDto',
}) {}
const text = '1 <= string <= 128' as const;
class PreferAssistantDto extends createArkDto(
  type({ 'choice?': type({ program: 'string <= 80', model: text, effort: text, 'speed?': text }).onUndeclaredKey('reject') }).onUndeclaredKey(
    'reject',
  ),
  { name: 'PreferAssistantDto' },
) {}
class FavouriteAssistantDto extends createArkDto(
  type({ program: 'string <= 80', model: /^[a-zA-Z0-9][a-zA-Z0-9._:/[\]-]{0,127}$/, favourite: 'boolean' }).onUndeclaredKey('reject'),
  { name: 'FavouriteAssistantDto' },
) {}

const person = (request: Request) => requirePerson(request, 'use the assistant');

@Controller('assistant')
@UseGuards(AuthGuard)
export class AssistantController {
  constructor(
    private readonly assistant: AssistantService,
    private readonly cache: CacheService,
    private readonly events: SSEService,
    private readonly auth: AuthService,
    @Optional() private readonly ingress?: ClusterIngress,
  ) {}

  private async dashboard(request: Request) {
    person(request);
    const sessionId = request.dashboardSessionId;
    if (!sessionId) throw new ForbiddenException();
    const privateLan =
      (await this.ingress?.address(request, true).then(
        () => true,
        () => false,
      )) ?? false;
    return { sessionId, privateLan };
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  assistantStatus(@Req() request: Request) {
    return this.assistant.status(person(request), request.dashboardSessionId);
  }

  @Put()
  async changeAssistant(@Req() request: Request, @Body() body: AssistantSettingsDto) {
    person(request);
    await this.assistant.enable(body.enabled);
    return { enabled: body.enabled };
  }

  /** For places that only need to know whether to offer it. Runs nothing. */
  @Get('enabled')
  @Header('Cache-Control', 'private, no-store')
  async assistantEnabled(@Req() request: Request) {
    person(request);
    return { enabled: await this.assistant.isEnabled() };
  }

  @Get('limits/:program')
  @Header('Cache-Control', 'private, no-store')
  assistantLimits(@Req() request: Request, @Param('program') program: string) {
    person(request);
    return this.assistant.limits(program);
  }

  @Put('programs')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async chooseAssistantProgram(@Req() request: Request, @Body() body: ChooseAssistantProgramDto) {
    person(request);
    await this.assistant.choose(body.program, body.use);
    return this.assistant.status(person(request));
  }

  @Put('favourites')
  favourite(@Req() request: Request, @Body() body: FavouriteAssistantDto) {
    return this.assistant.favourite(person(request), body);
  }

  @Put('preferred')
  prefer(@Req() request: Request, @Body() body: PreferAssistantDto) {
    return this.assistant.prefer(person(request), body.choice);
  }

  @Post('manage')
  @Throttle({ default: { limit: 6, ttl: 60000 } })
  manage(@Req() request: Request, @Body() body: ManageAssistantDto) {
    return this.assistant.manage(person(request), body.program, body.action);
  }

  @Post('login')
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 6, ttl: 60000 } })
  login(@Req() request: Request, @Body() body: LoginAssistantDto) {
    return this.assistant.begin(person(request), body.program);
  }

  @Post('finish')
  finish(@Req() request: Request, @Body() body: FinishAssistantDto) {
    return this.assistant.finish(person(request), body.id, body.code, body.cancel);
  }

  /** For a page that was loaded again, another tab or another device. */
  @Get('running')
  @Header('Cache-Control', 'private, no-store')
  async runningConversation(@Req() request: Request) {
    return { conversations: await this.assistant.running(person(request)) };
  }

  @Get('conversations')
  @Header('Cache-Control', 'private, no-store')
  async assistantConversations(@Req() request: Request) {
    return { conversations: await this.assistant.list(person(request)) };
  }

  @Get('conversations/:id')
  @Header('Cache-Control', 'private, no-store')
  assistantConversation(@Req() request: Request, @Param('id') id: string) {
    return this.assistant.read(id, person(request));
  }

  @Delete('conversations/:id')
  async removeAssistantConversation(@Req() request: Request, @Param('id') id: string) {
    await this.assistant.remove(id, person(request));
    return { removed: true };
  }

  @Post('unattended')
  unattended(@Req() request: Request, @Body() body: AssistantFullDto) {
    return this.assistant.full(person(request), body.allow, 'unattended');
  }

  @Post('root')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async root(@Req() request: Request, @Body() body: AssistantRootDto) {
    const id = person(request);
    if (body.allow) {
      if (!body.password) throw new ForbiddenException('Confirm your password first.');
      await this.auth.verifySensitiveAction(id, body.password, body.totpCode);
    }
    return this.assistant.root(id, body.allow);
  }

  @Post('full')
  full(@Req() request: Request, @Body() body: AssistantFullDto) {
    return this.assistant.full(person(request), body.allow);
  }

  @Put('conversations/:id/mode')
  mode(@Req() request: Request, @Param('id') id: string, @Body() body: AssistantModeDto) {
    return this.assistant.mode(person(request), id, body.mode);
  }

  @Post('conversations/:id/requests/:request')
  async answer(@Req() request: Request, @Param('id') id: string, @Param('request') key: string, @Body() body: unknown) {
    return this.assistant.respond(person(request), request.socket.localPort ?? 3000, id, key, body, await this.dashboard(request));
  }

  @Post('conversations/:id/secrets/:name/reveal')
  @Header('Cache-Control', 'private, no-store')
  reveal(@Req() request: Request, @Param('id') id: string, @Param('name') name: string) {
    return this.assistant.reveal(person(request), id, name);
  }

  @Post('conversations/:id/compact')
  compact(@Req() request: Request, @Param('id') id: string) {
    return this.assistant.compact(person(request), id, request.socket.localPort ?? 3000);
  }

  @Delete('conversations/:id/queued/:queued')
  cancelQueued(@Req() request: Request, @Param('id') id: string, @Param('queued') key: string) {
    return this.assistant.queued(person(request), id, key, request.socket.localPort ?? 3000, false);
  }

  @Post('conversations/:id/queued/:queued/steer')
  steerQueued(@Req() request: Request, @Param('id') id: string, @Param('queued') key: string) {
    return this.assistant.steer(person(request), id, key, request.socket.localPort ?? 3000);
  }

  @Post('conversations/:id/queued/:queued/send')
  sendQueued(@Req() request: Request, @Param('id') id: string, @Param('queued') key: string) {
    return this.assistant.queued(person(request), id, key, request.socket.localPort ?? 3000, true);
  }

  @Post('prepare')
  @ApiExcludeEndpoint()
  @HttpCode(204)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async prepareAssistant(@Req() request: Request, @Body() body: PrepareAssistantDto) {
    const userId = person(request);
    if (request.dashboardSessionId) await this.assistant.prepare(userId, request.dashboardSessionId, body);
  }

  @Post('messages')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async askAssistant(@Req() request: Request, @Body() body: AskAssistantDto) {
    return this.assistant.ask(person(request), body as typeof askSchema.infer, request.socket.localPort ?? 3000, {
      dashboard: await this.dashboard(request),
    });
  }

  @Post('conversations/:id/stop')
  async stopAssistant(@Req() request: Request, @Param('id') id: string) {
    await this.assistant.stop(id, person(request));
    return { stopped: true };
  }

  @Post('conversations/:id/actions/:action')
  async decideAssistantAction(
    @Req() request: Request,
    @Param('id') id: string,
    @Param('action') action: string,
    @Body() body: DecideAssistantActionDto,
  ) {
    return this.assistant.decide(
      person(request),
      request.socket.localPort ?? 3000,
      id,
      action,
      body.confirm,
      false,
      body.always,
      await this.dashboard(request),
    );
  }

  @Post('conversations/:id/actions/:action/reviewed')
  reviewed(@Req() request: Request, @Param('id') id: string, @Param('action') action: string, @Body() body: ReviewedAssistantActionDto) {
    return this.assistant.decide(person(request), request.socket.localPort ?? 3000, id, action, body.confirm, true, false, undefined, body.claim);
  }

  @Post('conversations/:id/actions/:action/claim')
  claimReview(@Req() request: Request, @Param('id') id: string, @Param('action') action: string, @Body() body: ClaimAssistantReviewDto) {
    return this.assistant.claim(person(request), id, action, body.claim);
  }

  @Sse('conversations/:id/live')
  @UseGuards(prepareTransport)
  assistantLive(@Req() request: Request, @Param('id') id: string, @Res({ passthrough: true }) response: Response) {
    const userId = person(request);
    const session = request.dashboardSessionId ?? request.cookies?.[SESSION_COOKIE_NAME];
    const current = () => typeof session === 'string' && this.cache.get(`session:${session}`) === String(userId);
    return requestStream(this.assistant.live(id, userId, request.query.delta === '1'), request, response, current, this.events.shutdownEvents());
  }
}
