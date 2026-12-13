import { AuthGuard } from '@/modules/auth/auth.guard';
import { ThemeFrameworkInstallService } from '@/modules/theme-framework-catalogue/theme-framework-install.service';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiResponse } from '@nestjs/swagger';
import { themeFrameworkRuntimeAvailable } from '@runtipi/common/schemas/theme-framework-registry';
import type { Request, Response } from 'express';
import { DesktopPreferencesDto } from './desktop-preferences.dto';
import { DesktopPreferencesService } from './desktop-preferences.service';
import { DesktopWallpaperService, WALLPAPER_LIMIT } from './desktop-wallpaper.service';

@Controller('desktop-preferences')
@UseGuards(AuthGuard)
export class DesktopPreferencesController {
  constructor(
    private readonly preferences: DesktopPreferencesService,
    private readonly wallpapers: DesktopWallpaperService,
    private readonly themes: ThemeFrameworkInstallService,
  ) {}

  @Get('wallpaper/info')
  wallpaperInfo(@Req() request: Request) {
    if (!request.user?.id) throw new UnauthorizedException();
    return this.wallpapers.info(request.user.id);
  }

  @Get('wallpaper')
  async wallpaper(@Req() request: Request, @Res() response: Response, @Query('version') version?: string) {
    if (!request.user?.id) throw new UnauthorizedException();
    const { data, hash, mime } = await this.wallpapers.read(request.user.id, version);
    response.set({
      'Content-Type': mime,
      'Content-Length': String(data.length),
      'Content-Disposition': 'inline; filename="wallpaper"',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      ETag: `"${hash}"`,
    });
    response.send(data);
  }

  @Post('wallpaper')
  @UseInterceptors(FileInterceptor('image', { limits: { fileSize: WALLPAPER_LIMIT, files: 1, fields: 0, parts: 2 } }))
  uploadWallpaper(@Req() request: Request, @UploadedFile() file?: { buffer: Buffer }) {
    if (!request.user?.id) throw new UnauthorizedException();
    if (!file?.buffer) throw new BadRequestException('Choose a PNG, JPEG or WebP image.');
    return this.wallpapers.upload(request.user.id, file.buffer);
  }

  @Delete('wallpaper')
  deleteWallpaper(@Req() request: Request) {
    if (!request.user?.id) throw new UnauthorizedException();
    return this.wallpapers.remove(request.user.id);
  }

  @Get('onboarding')
  @ApiResponse({ schema: { type: 'object', properties: { complete: { type: 'boolean' } }, required: ['complete'] } })
  onboarding(@Req() request: Request) {
    if (!request.user?.id) throw new UnauthorizedException();
    return this.preferences.onboarding(request.user.id);
  }

  @Post('onboarding')
  @ApiResponse({ status: 201, schema: { type: 'object', properties: { complete: { type: 'boolean' } }, required: ['complete'] } })
  completeOnboarding(@Req() request: Request, @Headers('x-orbis-reset-generation') generation?: string) {
    if (!request.user?.id) throw new UnauthorizedException();
    return this.preferences.completeOnboarding(request.user.id, generation ?? null);
  }

  @Get()
  @ApiResponse({ type: DesktopPreferencesDto })
  async get(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    if (!request.user?.id) throw new UnauthorizedException();
    const themesAvailable = themeFrameworkRuntimeAvailable && request.authMethod === 'session' && request.user.operator === true;
    const [snapshot, appearance] = await Promise.all([
      this.preferences.clientSnapshot(request.user.id),
      themesAvailable ? this.themes.startupAppearance(request.user.id) : undefined,
    ]);
    response.setHeader('X-Orbis-Reset-Generation', snapshot.generation ?? 'none');
    response.setHeader('Cache-Control', 'private, no-store');
    const capabilities = ['workspace-layout-v1', 'toolbar-order-v1'];
    if (themesAvailable) capabilities.push('framework-themes-v1');
    if (appearance === 'framework') capabilities.push('framework-selected-v1');
    if (appearance === 'default') capabilities.push('framework-default-v1');
    response.setHeader('X-Orbis-Preference-Capabilities', capabilities.join(' '));
    return snapshot.preferences;
  }

  @Put()
  @ApiResponse({ type: DesktopPreferencesDto })
  put(
    @Req() request: Request,
    @Body() body: DesktopPreferencesDto,
    @Headers('x-orbis-reset-generation') generation?: string,
    @Headers('x-orbis-unsplash-selection') expectedSelection?: string,
  ) {
    if (!request.user?.id) throw new UnauthorizedException();
    return this.preferences.write(request.user.id, body, generation ?? null, expectedSelection);
  }
}
