import { AuthGuard } from '@/modules/auth/auth.guard';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Put,
  Req,
  Res,
  UnauthorizedException,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { checkFolder } from '@runtipi/common/schemas/theme/check';
import { formatMessage, type Message } from '@runtipi/common/schemas/theme/messages';
import { type } from 'arktype';
import type { Request, Response } from 'express';
import { ThemeCatalogueService } from './theme-catalogue.service';
import { PackageProblem } from './theme-files';
import { withdrawnSchema } from './theme-schemas';
import { filesUrl, lookAddress, RefusedTheme, ThemeStoreService } from './theme-store.service';
import { sentFiles, ThemeUpload, type Upload } from './theme-upload';
import { ThemeAuthorGuard, ThemeManagerGuard } from './themes.guard';

function person(request: Request) {
  if (!request.user?.id) throw new UnauthorizedException();
  return request.user.id;
}
const isSignedIn = (request: Request) => Boolean(request.user) && request.authMethod !== 'forward-auth';
const withdrawal = type({ reason: withdrawnSchema.get('reason').or('null') }).onUndeclaredKey('reject');

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
function verdict(messages: Message[], ok: boolean) {
  const errors = messages.filter(({ level }) => level === 'error').length;
  const hints = messages.length - errors;
  const first = ok ? 'This theme can be installed.' : `Orbis cannot install this yet: ${plural(Math.max(errors, 1), 'problem')} to fix.`;
  const sorted = [...messages].sort((a, b) => Number(a.level === 'warning') - Number(b.level === 'warning'));
  return [hints ? `${first} ${plural(hints, 'hint')}.` : first, ...sorted.map(formatMessage)].join('\n');
}

@Controller('themes')
export class ThemesController {
  constructor(
    private readonly store: ThemeStoreService,
    private readonly catalogue: ThemeCatalogueService,
  ) {}

  @Get()
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: Request) {
    person(request);
    const themes = [];
    for (const theme of (await this.store.installed()).themes) {
      const loaded = await this.store.load(theme);
      const { id, name, version, bytes, addedAt, source, digest } = theme;
      const known = 'reason' in loaded ? null : loaded.manifest;
      themes.push({
        id,
        name,
        version,
        author: known?.author,
        description: known?.description,
        schemes: known?.schemes.map(({ id, name }) => ({ id, name })) ?? [],
        licence: known?.licence,
        website: known?.website,
        screenshots: known?.screenshots.map((file) => filesUrl(digest, file)) ?? [],
        changes: known?.changes ?? [],
        bytes,
        addedAt,
        source,
        withdrawn: theme.withdrawn?.reason ?? null,
        problem: 'reason' in loaded ? loaded.reason : null,
        look: 'reason' in loaded ? null : lookAddress(theme, loaded),
        update: source === 'catalogue' ? this.catalogue.updateFor(id, version) : null,
      });
    }
    return { manage: request.user?.operator === true, themes };
  }

  @Get('mine')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async mine(@Req() request: Request) {
    return { ...(await this.store.current(person(request))), manage: request.user?.operator === true };
  }

  @Put('mine')
  @UseGuards(AuthGuard)
  choose(@Req() request: Request, @Body() body: unknown) {
    return this.store.choose(person(request), body);
  }

  @Get('sign-in')
  @SkipThrottle()
  @Header('Cache-Control', 'no-store')
  async signIn() {
    const { problem: _reason, ...current } = await this.store.current('sign-in');
    return current.look ? current : { ...current, theme: null, scheme: null };
  }

  @Put('sign-in')
  @UseGuards(AuthGuard, ThemeManagerGuard)
  chooseSignIn(@Body() body: unknown) {
    return this.store.choose('sign-in', body);
  }

  @Post()
  @UseGuards(AuthGuard, ThemeManagerGuard)
  @UseInterceptors(ThemeUpload)
  async install(@Body() body: unknown, @UploadedFiles() uploads?: Upload[]) {
    const files = await sentFiles(body, uploads).catch((error) => {
      throw error instanceof PackageProblem ? new RefusedTheme(error.findings) : error;
    });
    return this.store.install(files, 'file');
  }

  @Post('check')
  @HttpCode(200)
  @UseGuards(AuthGuard, ThemeAuthorGuard)
  @UseInterceptors(ThemeUpload)
  async check(@Body() body: unknown, @UploadedFiles() uploads?: Upload[]) {
    try {
      const { ok, kind, manifest, messages } = checkFolder(await sentFiles(body, uploads));
      return { ok, kind, manifest, messages, text: verdict(messages, ok) };
    } catch (error) {
      if (!(error instanceof PackageProblem)) throw error;
      return { ok: false, kind: 'theme', manifest: null, messages: error.findings, text: verdict(error.findings, false) };
    }
  }

  @Get('catalogue')
  @UseGuards(AuthGuard, ThemeManagerGuard)
  @Header('Cache-Control', 'private, no-store')
  readCatalogue() {
    return this.catalogue.list();
  }

  @Post('catalogue/:id')
  @UseGuards(AuthGuard, ThemeManagerGuard)
  installFromCatalogue(@Param('id') id: string) {
    return this.catalogue.install(id);
  }

  @Get('files/:digest/*file')
  @SkipThrottle()
  async file(@Req() request: Request, @Res() response: Response, @Param('digest') digest: string, @Param('file') file: string | string[]) {
    const signedIn = isSignedIn(request);
    const found = await this.store.file(digest, [file].flat().join('/'), signedIn);
    // Without a session every other address answers the same, whether there is something or not.
    response.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    if (!found) {
      response
        .status(signedIn ? 404 : 401)
        .json({ statusCode: signedIn ? 404 : 401, message: signedIn ? 'This file is not there.' : 'Unauthorized' });
      return;
    }
    response.set({
      'Content-Type': found.type,
      'Content-Disposition': 'attachment',
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    response.send(found.bytes);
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
  @UseGuards(AuthGuard, ThemeManagerGuard)
  async remove(@Param('id') id: string) {
    await this.store.remove(id);
    return { removed: true };
  }
}
