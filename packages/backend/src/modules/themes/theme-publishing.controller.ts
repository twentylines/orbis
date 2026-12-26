import { SHA256 } from '@/common/values';
import { AuthGuard } from '@/modules/auth/auth.guard';
import { BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Req, StreamableFile, UseGuards } from '@nestjs/common';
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
  constructor(private readonly publishing: ThemePublishingService) {}

  @Get()
  @UseGuards(ThemeAuthorGuard)
  @Header('Cache-Control', 'private, no-store')
  list() {
    return this.publishing.list();
  }

  @Get('files/:digest')
  @UseGuards(ThemeManagerGuard)
  @Header('Cache-Control', 'private, no-store')
  async download(@Param('digest') digest: string) {
    return new StreamableFile(await this.publishing.download(digest), {
      type: 'application/zip',
      disposition: 'attachment; filename="orbis-theme.zip"',
    });
  }

  @Post(':id/prepare')
  @HttpCode(200)
  @UseGuards(ThemeManagerGuard)
  prepare(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const wish = wishSchema(body ?? {});
    if (wish instanceof type.errors) throw new BadRequestException('Say in at most 2000 characters what is new.');
    return this.publishing.prepare(id, { version: wish.version ?? 'installed', notes: wish.notes }, request.user?.username ?? '');
  }

  @Post(':id')
  @UseGuards(ThemeManagerGuard)
  publish(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const given = consentSchema(body);
    if (given instanceof type.errors) throw new BadRequestException('Look at what goes public, then confirm it.');
    const { version = 'installed', notes, ...consent } = given;
    return this.publishing.publish(id, { version, notes }, consent, request.user?.username ?? '');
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
  asked(@Req() request: Request, @Param('id') id: string) {
    return this.publishing.asked(id, request.user?.username ?? '');
  }

  @Delete(':id/request')
  @UseGuards(ThemeManagerGuard)
  async decline(@Param('id') id: string) {
    await this.publishing.decline(id);
    return { declined: true };
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @UseGuards(ThemeManagerGuard)
  withdraw(@Param('id') id: string, @Body() body: unknown) {
    const given = withdrawalSchema(body);
    if (given instanceof type.errors) throw new BadRequestException('Say in at most 500 characters why you withdraw it.');
    return this.publishing.withdraw(id, given.reason, given.versions);
  }

  @Post('key/replace')
  @HttpCode(200)
  @UseGuards(ThemeManagerGuard)
  async replaceKey() {
    await this.publishing.replaceKey();
    return { replaced: true };
  }
}
