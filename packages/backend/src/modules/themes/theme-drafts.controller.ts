import { isRecord } from '@/common/values';
import { AuthGuard } from '@/modules/auth/auth.guard';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { SHA256 } from '@/common/values';
import { type } from 'arktype';
import type { Request, Response } from 'express';
import { harmless } from './harmless';
import { ThemeDraftsService, type Version } from './theme-drafts.service';
import { PackageProblem } from './theme-files';
import { RefusedTheme } from './theme-store.service';
import { sentFiles, ThemeUpload, ThemeUploadProblems, type Upload } from './theme-upload';
import { themeIdSchema } from './theme-schemas';
import { ThemeAuthorGuard, ThemeManagerGuard, ThemeLocalGuard } from './themes.guard';

const digest = type(SHA256);
const approval = type({ digest, 'replace?': digest }).onUndeclaredKey('reject');
const base = type({ id: themeIdSchema, version: "'draft' | 'installed'" }).onUndeclaredKey('reject');
/** The theme that a few changed files belong to. */
export function baseOf(onto: unknown) {
  if (onto === undefined) return undefined;
  const given = base(onto);
  if (given instanceof type.errors) throw new BadRequestException('Say which theme these files belong to: its id, and "draft" or "installed".');
  return given;
}
const added = type({ 'addCss?': 'string <= 100000', 'rewrite?': 'boolean' });
export function stylesOf({ addCss, rewrite }: Record<string, unknown>) {
  const given = added({ ...(addCss === undefined ? {} : { addCss }), ...(rewrite === undefined ? {} : { rewrite }) });
  if (given instanceof type.errors) throw new BadRequestException('addCss is text, and rewrite is true or false.');
  return given;
}
const author = (request: Request) => (request.dashboardSessionId ? ('person' as const) : ('ai' as const));
function versionOf(version = 'installed'): Version {
  if (version !== 'draft' && version !== 'installed') throw new BadRequestException('Ask for the version "draft" or "installed".');
  return version;
}

@UseFilters(ThemeUploadProblems)
@Controller('themes')
@UseGuards(AuthGuard, ThemeAuthorGuard)
export class ThemeDraftsController {
  constructor(private readonly drafts: ThemeDraftsService) {}

  @Post('drafts/clone')
  @HttpCode(200)
  clone(@Body() body: unknown, @Req() request: Request) {
    if (!isRecord(body) || !themeIdSchema.allows(body.from) || typeof body.name !== 'string' || !body.name.trim() || body.name.length > 40)
      throw new BadRequestException('Choose an installed theme and a name up to 40 characters.');
    if (body.scheme != null && typeof body.scheme !== 'string') throw new BadRequestException('Choose a colour scheme of this theme.');
    return this.drafts.clone(body.from, body.name.trim(), body.scheme ?? null, request.agent?.conversationActive);
  }

  @Get('drafts')
  @Header('Cache-Control', 'private, no-store')
  async list() {
    return { drafts: await this.drafts.list() };
  }

  /** Text alone can come as JSON. Pictures, fonts and sounds that the theme already has stay then, because JSON cannot carry them. */
  @Post('drafts')
  @HttpCode(200)
  @UseInterceptors(ThemeUpload)
  async save(@Req() request: Request, @Body() body: unknown, @UploadedFiles() uploads?: Upload[]) {
    const { replaces, onto, ownDraft, addCss, rewrite, ...sent } = isRecord(body) ? body : {};
    if (replaces !== undefined && !digest.allows(replaces)) throw new BadRequestException('"replaces" is the digest of the draft you have read.');
    const files = await sentFiles(sent, uploads).catch((error) => {
      throw error instanceof PackageProblem ? new RefusedTheme(error.findings) : error;
    });
    if (uploads?.length) return this.drafts.save(files, author(request), replaces);
    const base = baseOf(onto);
    if (ownDraft === true && base?.version === 'installed') throw new BadRequestException('Use clone_theme before editing installed files.');
    const { files: complete, gone } = await this.drafts.completed(files, base, ownDraft === true, stylesOf({ addCss, rewrite }));
    return { ...(await this.drafts.save(complete, author(request), replaces, ownDraft === true)), ...(gone.length ? { gone } : {}) };
  }

  /** The way out when the list of drafts cannot be read. */
  @Delete('drafts')
  @UseGuards(ThemeManagerGuard)
  async discardAll() {
    await this.drafts.discardAll();
    return { discarded: true };
  }

  @Get('drafts/:id')
  @Header('Cache-Control', 'private, no-store')
  review(@Param('id') id: string) {
    return this.drafts.review(id);
  }

  @Post('drafts/:id/approve')
  @UseGuards(ThemeLocalGuard)
  approve(@Param('id') id: string, @Body() body: unknown) {
    const given = approval(body);
    if (given instanceof type.errors) throw new BadRequestException('Look at the draft again, then install it.');
    return this.drafts.approve(id, given.digest, given.replace);
  }

  @Delete('drafts/:id')
  async discard(@Req() request: Request, @Param('id') id: string) {
    if (author(request) === 'ai' && (await this.drafts.list()).some((draft) => draft.id === id && draft.from === 'person'))
      throw new ForbiddenException('A person saved this draft, so only a person can discard it.');
    await this.drafts.discard(id);
    return { discarded: true };
  }

  @Get('packages/:id')
  async download(@Res() response: Response, @Param('id') id: string, @Query('version') version?: string) {
    const pack = await this.drafts.package(id, versionOf(version));
    response.set({
      ...harmless,
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${pack.id}-${pack.version.replace(/[^\w.+-]/g, '') || 'draft'}.orbis"`,
      'Cache-Control': 'private, no-store',
    });
    response.send(pack.bytes);
  }

  /** The texts as they are, and what else the package holds. */
  @Get('packages/:id/files')
  @Header('Cache-Control', 'private, no-store')
  files(@Param('id') id: string, @Query('version') version?: string) {
    return this.drafts.texts(id, versionOf(version));
  }
}
