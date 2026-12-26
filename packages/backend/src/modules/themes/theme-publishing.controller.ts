import { UserRepository } from '../user/user.repository';
import { SHA256 } from '@/common/values';
import { AuthGuard } from '@/modules/auth/auth.guard';
import {
  BadRequestException,
  ForbiddenException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Req,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { type } from 'arktype';
import type { Request } from 'express';
import { notesSchema, reasonSchema } from './theme-publication';
import { ThemePublishingService } from './theme-publishing.service';
import { versionSchema } from './theme-schemas';
import { ThemeAuthorGuard, ThemeManagerGuard, ThemeRequestGuard } from './themes.guard';

const wishSchema = type({ 'version?': "'draft' | 'installed'", 'notes?': notesSchema }).onUndeclaredKey('reject');
const askSchema = type({ 'notes?': notesSchema }).onUndeclaredKey('reject');
const consentSchema = type({ 'version?': "'draft' | 'installed'", 'notes?': notesSchema, digest: SHA256, 'personal?': 'boolean' }).onUndeclaredKey(
  'reject',
);
const withdrawalSchema = type({ reason: reasonSchema, 'versions?': versionSchema.array().atMostLength(200) }).onUndeclaredKey('reject');

@Controller('themes/publishing')
@UseGuards(AuthGuard)
export class ThemePublishingController {
  constructor(
    private readonly publishing: ThemePublishingService,
    private readonly users: UserRepository,
  ) {}

  private async owner(request: Request) {
    const id = request.user?.id;
    if (!id || !request.dashboardSessionId || request.agent || (await this.users.getFirstOperator())?.id !== id)
      throw new ForbiddenException('Only the owner can publish themes.');
    return id;
  }

  @Get('github')
  @UseGuards(ThemeManagerGuard)
  @Header('Cache-Control', 'private, no-store')
  async connection(@Req() request: Request) {
    return this.publishing.connection(await this.owner(request));
  }

  @Post('github/connect')
  @UseGuards(ThemeManagerGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async connect(@Req() request: Request) {
    return this.publishing.connect(await this.owner(request), request.dashboardSessionId ?? '');
  }

  @Post('github/poll')
  @UseGuards(ThemeManagerGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async poll(@Req() request: Request) {
    return this.publishing.poll(await this.owner(request), request.dashboardSessionId ?? '');
  }

  @Delete('github')
  @UseGuards(ThemeManagerGuard)
  async disconnect(@Req() request: Request) {
    await this.owner(request);
    return this.publishing.disconnect();
  }

  @Get()
  @UseGuards(ThemeAuthorGuard)
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: Request) {
    const owner =
      request.dashboardSessionId && !request.agent && (await this.users.getFirstOperator())?.id === request.user?.id ? request.user?.id : undefined;
    return this.publishing.list(owner);
  }

  @Get('files/:digest')
  @UseGuards(ThemeManagerGuard)
  @Header('Cache-Control', 'private, no-store')
  async download(@Req() request: Request, @Param('digest') digest: string) {
    await this.owner(request);
    return new StreamableFile(await this.publishing.download(digest), {
      type: 'application/zip',
      disposition: 'attachment; filename="orbis-theme.zip"',
    });
  }

  @Post(':id/prepare')
  @HttpCode(200)
  @UseGuards(ThemeManagerGuard)
  async prepare(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const wish = wishSchema(body ?? {});
    if (wish instanceof type.errors) throw new BadRequestException('Say in at most 2000 characters what is new.');
    return this.publishing.prepare(
      id,
      { version: wish.version ?? 'installed', notes: wish.notes },
      request.user?.username ?? '',
      await this.owner(request),
    );
  }

  @Post(':id')
  @UseGuards(ThemeManagerGuard)
  async publish(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const given = consentSchema(body);
    if (given instanceof type.errors) throw new BadRequestException('Look at what goes public, then confirm it.');
    const { version = 'installed', notes, ...consent } = given;
    return this.publishing.publish(id, { version, notes }, consent, request.user?.username ?? '', await this.owner(request));
  }

  @Post(':id/request')
  @HttpCode(200)
  @UseGuards(ThemeRequestGuard)
  ask(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const wish = askSchema(body ?? {});
    if (wish instanceof type.errors) throw new BadRequestException('Say in at most 2000 characters what is new.');
    return this.publishing.ask(id, wish.notes, request.user?.username ?? '', request.agent?.name ?? '');
  }

  @Get(':id/request')
  @UseGuards(ThemeManagerGuard)
  @Header('Cache-Control', 'private, no-store')
  async asked(@Req() request: Request, @Param('id') id: string) {
    return this.publishing.asked(id, request.user?.username ?? '', await this.owner(request));
  }

  @Delete(':id/request')
  @UseGuards(ThemeManagerGuard)
  async decline(@Req() request: Request, @Param('id') id: string) {
    await this.owner(request);
    await this.publishing.decline(id);
    return { declined: true };
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @UseGuards(ThemeManagerGuard)
  async withdraw(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const given = withdrawalSchema(body);
    if (given instanceof type.errors) throw new BadRequestException('Say in at most 500 characters why you withdraw it.');
    return this.publishing.withdraw(id, given.reason, given.versions, await this.owner(request));
  }

  @Post('key/replace')
  @HttpCode(200)
  @UseGuards(ThemeManagerGuard)
  async replaceKey(@Req() request: Request) {
    await this.owner(request);
    await this.publishing.replaceKey();
    return { replaced: true };
  }
}
