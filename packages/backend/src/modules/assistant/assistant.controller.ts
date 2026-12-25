import { UUID_V4 } from '@/common/values';
import { SESSION_COOKIE_NAME } from '@/common/constants';
import { CacheService } from '@/core/cache/cache.service';
import { prepareStreamResponse, requestStream } from '@/core/sse/session-stream';
import { SSEService } from '@/core/sse/sse.service';
import { Body, type CanActivate, Controller, Delete, Get, Header, Param, Post, Put, Req, Res, Sse, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { type } from 'arktype';
import type { Request, Response } from 'express';
import { createArkDto } from 'nestjs-arktype';
import { requirePerson } from '../agent-access/agent-access.controller';
import { AuthGuard } from '../auth/auth.guard';
import { AssistantService } from './assistant.service';

const askSchema = type({
  'conversation?': UUID_V4,
  program: 'string <= 80',
  text: type('string.trim').to('1 <= string <= 8000'),
}).onUndeclaredKey('reject');
class AskAssistantDto extends createArkDto(askSchema, { name: 'AskAssistantDto', input: true }) {}
class AssistantSettingsDto extends createArkDto(type({ enabled: 'boolean' }).onUndeclaredKey('reject'), { name: 'AssistantSettingsDto' }) {}
class DecideAssistantActionDto extends createArkDto(type({ confirm: 'boolean' }).onUndeclaredKey('reject'), { name: 'DecideAssistantActionDto' }) {}

class ChooseAssistantProgramDto extends createArkDto(type({ program: 'string <= 80', use: 'boolean' }).onUndeclaredKey('reject'), {
  name: 'ChooseAssistantProgramDto',
}) {}

const person = (request: Request) => requirePerson(request, 'use the assistant');

const prepareTransport: CanActivate = {
  canActivate(context) {
    prepareStreamResponse(context.switchToHttp().getResponse<Response>());
    return true;
  },
};

@Controller('assistant')
@UseGuards(AuthGuard)
export class AssistantController {
  constructor(
    private readonly assistant: AssistantService,
    private readonly cache: CacheService,
    private readonly events: SSEService,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  assistantStatus(@Req() request: Request) {
    person(request);
    return this.assistant.status();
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

  @Put('programs')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async chooseAssistantProgram(@Req() request: Request, @Body() body: ChooseAssistantProgramDto) {
    person(request);
    await this.assistant.choose(body.program, body.use);
    return this.assistant.status();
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

  @Post('messages')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  askAssistant(@Req() request: Request, @Body() body: AskAssistantDto) {
    return this.assistant.ask(person(request), body as typeof askSchema.infer);
  }

  @Post('conversations/:id/stop')
  async stopAssistant(@Req() request: Request, @Param('id') id: string) {
    await this.assistant.stop(id, person(request));
    return { stopped: true };
  }

  @Post('conversations/:id/actions/:action')
  decideAssistantAction(@Req() request: Request, @Param('id') id: string, @Param('action') action: string, @Body() body: DecideAssistantActionDto) {
    return this.assistant.decide(person(request), request.socket.localPort ?? 3000, id, action, body.confirm);
  }

  @Sse('conversations/:id/live')
  @UseGuards(prepareTransport)
  assistantLive(@Req() request: Request, @Param('id') id: string, @Res({ passthrough: true }) response: Response) {
    const userId = person(request);
    const session = request.dashboardSessionId ?? request.cookies?.[SESSION_COOKIE_NAME];
    const current = () => typeof session === 'string' && this.cache.get(`session:${session}`) === String(userId);
    return requestStream(this.assistant.live(id, userId), request, response, current, this.events.shutdownEvents());
  }
}
