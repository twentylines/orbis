import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { isRecord, sameJson, SHA256, UUID_V4 } from '@/common/values';
import { AuthGuard } from '@/modules/auth/auth.guard';
import { AuthService } from '@/modules/auth/auth.service';
import { UserRepository } from '@/modules/user/user.repository';
import { ConfigurationService } from '@/core/config/configuration.service';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UploadedFiles,
  UseGuards,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { isThemeTopic, themeTopics } from '@runtipi/common/schemas/theme/guide';
import { formatMessage, type Message } from '@runtipi/common/schemas/theme/messages';
import { type } from 'arktype';
import type { Request, Response } from 'express';
import { checkTheme } from './theme-check';
import { ThemeCatalogueService } from './theme-catalogue.service';
import { harmless } from './harmless';
import { rememberedAccount, rememberLook } from './look-cookie';
import { baseOf, stylesOf } from './theme-drafts.controller';
import { ThemeDraftsService } from './theme-drafts.service';
import { PackageProblem } from './theme-files';
import { noChoice, versionSchema, withdrawnSchema } from './theme-schemas';
import { themeGuide, themeGuideTopic } from './theme-guide';
import { filesUrl, lookAddress, RefusedTheme, ThemeStoreService } from './theme-store.service';
import { sentFiles, ThemeUpload, ThemeUploadProblems, type Upload } from './theme-upload';
import { ThemeAuthorGuard, ThemeManagerGuard, ThemeLocalGuard } from './themes.guard';

const packed = promisify(gzip);

function person(request: Request) {
  if (!request.user?.id) throw new UnauthorizedException();
  return request.user.id;
}
const isSignedIn = (request: Request) => Boolean(request.user) && request.authMethod !== 'forward-auth';
const withdrawal = type({ reason: withdrawnSchema.get('reason').or('null') }).onUndeclaredKey('reject');

const removalSchema = type({ 'digest?': SHA256, 'undoCopy?': UUID_V4 }).onUndeclaredKey('reject');
const wanted = type({ version: versionSchema, sha256: SHA256 }).onUndeclaredKey('reject');

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
function verdict(messages: Message[], ok: boolean) {
  const errors = messages.filter(({ level }) => level === 'error').length;
  const hints = messages.length - errors;
  const first = ok ? 'This theme can be installed.' : `Orbis cannot install this yet: ${plural(Math.max(errors, 1), 'problem')} to fix.`;
  const sorted = [...messages].sort((a, b) => Number(a.level === 'warning') - Number(b.level === 'warning'));
  return [hints ? `${first} ${plural(hints, 'hint')}.` : first, ...sorted.map(formatMessage)].join('\n');
}

@UseFilters(ThemeUploadProblems)
@Controller('themes')
export class ThemesController {
  constructor(
    private readonly store: ThemeStoreService,
    private readonly drafts: ThemeDraftsService,
    private readonly catalogue: ThemeCatalogueService,
    private readonly auth: AuthService,
    private readonly config: ConfigurationService,
    private readonly users: UserRepository,
  ) {}

  /** The look of the account that used this browser last, or of the owner in a browser nobody signed in with. */
  private async withoutSession(request: Request) {
    const account = rememberedAccount(request, this.config.get('jwtSecret'));
    if (account !== null) return this.store.current(account);
    return this.store.currentForStrangers((await this.users.getFirstOperator())?.id ?? null);
  }

  @Get()
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: Request) {
    person(request);
    const themes = [];
    const known = await this.store.installed();
    for (const theme of known.themes) {
      const loaded = await this.store.load(theme);
      const { id, name, version, bytes, addedAt, source, digest } = theme;
      const about = 'reason' in loaded ? null : loaded.manifest;
      themes.push({
        id,
        name,
        version,
        author: about?.author,
        description: about?.description,
        schemes: about?.schemes.map(({ id, name }) => ({ id, name })) ?? [],
        licence: about?.licence,
        website: about?.website,
        screenshots: about?.screenshots.map((file) => filesUrl(digest, file)) ?? [],
        changes: about?.changes ?? [],
        bytes,
        addedAt,
        digest,
        source,
        withdrawn: theme.withdrawn?.reason ?? null,
        problem: 'reason' in loaded ? loaded.reason : null,
        look: 'reason' in loaded ? null : lookAddress(theme, loaded),
        update: source === 'catalogue' ? this.catalogue.updateFor(theme) : null,
      });
    }
    return { manage: request.user?.operator === true, problem: known.state === 'unknown' ? known.reason : null, themes };
  }

  @Get('reference')
  @UseGuards(AuthGuard)
  reference() {
    return themeGuide();
  }

  @Get('guide')
  @UseGuards(AuthGuard)
  guide(@Query('topic') topic?: string) {
    if (topic !== undefined && !isThemeTopic(topic))
      throw new BadRequestException(`The guide has the topics ${Object.keys(themeTopics).join(', ')}.`);
    return themeGuideTopic(topic);
  }

  @Get('mine')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async mine(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    rememberLook(request, response, this.config.get('jwtSecret'));
    const account = person(request);
    return {
      ...(await this.store.current(account)),
      decides: await this.store.decides(account),
      manage: request.user?.operator === true,
      ...(request.agent && (await this.store.desktopOf(account))),
    };
  }

  @Put('mine')
  @UseGuards(AuthGuard)
  choose(@Req() request: Request, @Res({ passthrough: true }) response: Response, @Body() body: unknown) {
    rememberLook(request, response, this.config.get('jwtSecret'));
    return this.store.choose(person(request), body);
  }

  @Get('sign-in')
  @SkipThrottle()
  @Header('Cache-Control', 'private, no-store')
  async signIn(@Req() request: Request) {
    const { problem: _reason, ...current } = await this.withoutSession(request);
    return current.look ? current : { ...noChoice, look: null };
  }

  @Post()
  @UseGuards(AuthGuard, ThemeManagerGuard)
  @UseInterceptors(ThemeUpload)
  async install(@Body() body: unknown, @UploadedFiles() uploads?: Upload[], @Query('replace') replace?: string) {
    if (replace !== undefined && !type(SHA256).allows(replace)) throw new BadRequestException('Review the installed theme before replacing it.');
    const files = await sentFiles(body, uploads).catch((error) => {
      throw error instanceof PackageProblem ? new RefusedTheme(error.findings) : error;
    });
    return this.store.install(files, 'file', { replace });
  }

  @Post('check')
  @HttpCode(200)
  @UseGuards(AuthGuard, ThemeAuthorGuard)
  @UseInterceptors(ThemeUpload)
  async check(@Body() body: unknown, @UploadedFiles() uploads?: Upload[]) {
    try {
      const { onto, addCss, rewrite, ...sent } = isRecord(body) ? body : {};
      const files = await sentFiles(sent, uploads);
      const { ok, kind, manifest, messages } = checkTheme(
        uploads?.length ? files : (await this.drafts.completed(files, baseOf(onto), false, stylesOf({ addCss, rewrite }))).files,
      );
      return { ok, kind, manifest, messages, text: verdict(messages, ok) };
    } catch (error) {
      if (!(error instanceof PackageProblem)) throw error;
      return { ok: false, kind: 'theme', manifest: null, messages: error.findings, text: verdict(error.findings, false) };
    }
  }

  @Get('catalogue')
  @UseGuards(AuthGuard, ThemeLocalGuard)
  @Header('Cache-Control', 'private, no-store')
  readCatalogue(@Query('search') search?: string, @Query('category') category?: string, @Query('refresh') refresh?: string) {
    return this.catalogue.list({ search: String(search ?? ''), afresh: refresh === '1', ...(category ? { category: String(category) } : {}) });
  }

  @Get('catalogue/:id')
  @UseGuards(AuthGuard, ThemeLocalGuard)
  @Header('Cache-Control', 'private, no-store')
  details(@Param('id') id: string) {
    return this.catalogue.details(id);
  }

  @Get('catalogue/:id/pictures/:sha256')
  @SkipThrottle()
  @UseGuards(AuthGuard, ThemeManagerGuard)
  async picture(@Res() response: Response, @Param('id') id: string, @Param('sha256') sha256: string) {
    const found = await this.catalogue.picture(id, sha256);
    if (!found) throw new NotFoundException('This picture is not there.');
    response.set({ ...harmless, 'Content-Type': found.type, 'Cache-Control': 'private, max-age=31536000, immutable' });
    response.send(found.bytes);
  }

  @Post('catalogue/:id')
  @UseGuards(AuthGuard, ThemeLocalGuard)
  async installFromCatalogue(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const given = wanted(body ?? {});
    if (given instanceof type.errors) throw new BadRequestException('Review the current version in the theme store before installing it.');
    const recheck = request.agent?.fullControl;
    if (recheck) {
      return this.catalogue.install(id, given, async () => {
        if (!(await recheck())) throw new UnauthorizedException('Full Control is no longer available. Nothing was installed.');
      });
    }
    const before = await this.auth.operatorActionContext(request);
    const confirm = async () => {
      if (!sameJson(before, await this.auth.operatorActionContext(request)))
        throw new ConflictException('Your sign-in changed, so nothing was installed. Try again.');
    };
    return this.catalogue.install(id, given, confirm);
  }

  /** For a lost record of withdrawals. Themes stay off until an operator allows each of them again. */
  @Post('repair')
  @HttpCode(200)
  @UseGuards(AuthGuard, ThemeManagerGuard)
  async repair() {
    const known = await this.store.repair();
    if (known.state === 'unknown') throw new ServiceUnavailableException(known.reason);
    return { themes: known.themes.map(({ id, name, withdrawn }) => ({ id, name, withdrawn: withdrawn?.reason ?? null })) };
  }

  @Get('files/:digest/*file')
  @SkipThrottle()
  async file(@Req() request: Request, @Res() response: Response, @Param('digest') digest: string, @Param('file') file: string | string[]) {
    const signedIn = isSignedIn(request);
    const name = [file].flat().join('/');
    const found =
      (await this.store.file(digest, name, signedIn || (await this.withoutSession(request)).look?.id || null)) ??
      (signedIn && request.user?.operator === true ? await this.drafts.file(digest, name) : null);
    // Without a session every other address answers the same, whether there is something or not.
    response.set(harmless);
    if (!found) {
      response
        .status(signedIn ? 404 : 401)
        .json({ statusCode: signedIn ? 404 : 401, message: signedIn ? 'This file is not there.' : 'Unauthorized' });
      return;
    }
    response.set({
      'Content-Type': found.type,
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    const packs = found.type.startsWith('application/json') && request.acceptsEncodings('gzip') === 'gzip';
    if (packs) response.set({ 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    response.send(packs ? await packed(found.bytes) : found.bytes);
  }

  @Put(':id/withdrawn')
  @UseGuards(AuthGuard, ThemeManagerGuard)
  async withdraw(@Param('id') id: string, @Body() body: unknown) {
    const given = withdrawal(body);
    if (given instanceof type.errors) throw new BadRequestException('Say in at most 500 characters why this theme is withdrawn.');
    await this.store.withdraw(id, given.reason);
    return { withdrawn: given.reason };
  }

  @Delete(':id')
  @UseGuards(AuthGuard, ThemeLocalGuard)
  async remove(@Param('id') id: string, @Body() body?: unknown) {
    const given = removalSchema(body ?? {});
    if (given instanceof type.errors) throw new BadRequestException(given.summary);
    await this.store.remove(id, given.digest, given.undoCopy);
    return { removed: true };
  }
}
