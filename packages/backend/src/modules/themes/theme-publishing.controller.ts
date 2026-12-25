import { SHA256 } from '@/common/values';
import { AuthGuard } from '@/modules/auth/auth.guard';
import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { type } from 'arktype';
import type { Request } from 'express';
import { notesSchema, reasonSchema } from './theme-publication';
import { ThemePublishingService } from './theme-publishing.service';
import { versionSchema } from './theme-schemas';
import { ThemeAuthorGuard, ThemeManagerGuard } from './themes.guard';

const wishSchema = type({ 'version?': "'draft' | 'installed'", 'notes?': notesSchema }).onUndeclaredKey('reject');
const consentSchema = type({ 'version?': "'draft' | 'installed'", 'notes?': notesSchema, digest: SHA256, 'personal?': 'boolean' }).onUndeclaredKey(
  'reject',
);
const withdrawalSchema = type({ reason: reasonSchema, 'versions?': versionSchema.array().atMostLength(200) }).onUndeclaredKey('reject');

@Controller('themes/publishing')
@UseGuards(AuthGuard, ThemeAuthorGuard)
export class ThemePublishingController {
  constructor(private readonly publishing: ThemePublishingService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list() {
    return this.publishing.list();
  }

  @Post(':id/prepare')
  @HttpCode(200)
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
    const author = request.dashboardSessionId ? 'person' : 'ai';
    return this.publishing.publish(id, { version, notes }, consent, request.user?.username ?? '', author);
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
