import { revisionOf } from '@/common/revision';
import { AuthGuard } from '@/modules/auth/auth.guard';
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
import { ApiHeader, ApiResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { DesktopPreferencesDto } from './desktop-preferences.dto';
import { coloursRevision, DesktopPreferencesService } from './desktop-preferences.service';
import { DesktopWallpaperService, WALLPAPER_LIMIT } from './desktop-wallpaper.service';

@Controller('desktop-preferences')
@UseGuards(AuthGuard)
export class DesktopPreferencesController {
  constructor(
    private readonly preferences: DesktopPreferencesService,
    private readonly wallpapers: DesktopWallpaperService,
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

  @Post('wallpaper/web')
  savePicture(@Req() request: Request, @Body('image') image: string) {
    if (!request.user?.id) throw new UnauthorizedException();
    if (typeof image !== 'string' || !/^[a-f0-9]{64}$/.test(image)) throw new BadRequestException('Choose a wallpaper from the search.');
    return this.wallpapers.savePicture(request.user.id, image);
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
    const snapshot = await this.preferences.clientSnapshot(request.user.id);
    response.setHeader('X-Orbis-Reset-Generation', snapshot.generation ?? 'none');
    response.setHeader('X-Orbis-Workspace-Revision', revisionOf(snapshot.preferences.workspace));
    response.setHeader('X-Orbis-Colours-Revision', coloursRevision(snapshot.preferences));
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Orbis-Preference-Capabilities', 'workspace-layout-v1 toolbar-order-v1');
    return snapshot.preferences;
  }

  @Put()
  @ApiResponse({ type: DesktopPreferencesDto })
  @ApiHeader({ name: 'x-orbis-preference-fields', required: false, description: 'What changed, as in "density workspace.pinnedApps".' })
  @ApiHeader({ name: 'if-match', required: false, description: 'The revision of the preferences this change was made from.' })
  @ApiHeader({ name: 'x-orbis-workspace-revision', required: false, description: 'The same for the workspace alone.' })
  @ApiHeader({ name: 'x-orbis-colours-revision', required: false, description: 'The same for the preset and the own presets.' })
  @ApiHeader({ name: 'x-orbis-preference-reset', required: false, description: 'Says "all" when everything is meant to start over.' })
  async put(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body() body: DesktopPreferencesDto,
    @Headers('x-orbis-reset-generation') generation?: string,
    @Headers('x-orbis-unsplash-selection') expectedSelection?: string,
    @Headers('x-orbis-preference-fields') fields?: string,
    @Headers('if-match') loaded?: string,
    @Headers('x-orbis-workspace-revision') workspace?: string,
    @Headers('x-orbis-colours-revision') colours?: string,
    @Headers('x-orbis-preference-reset') reset?: string,
  ) {
    if (!request.user?.id) throw new UnauthorizedException();
    const saved = await this.preferences.write(request.user.id, body, {
      generation: generation ?? null,
      expectedSelection,
      fields,
      loaded,
      workspace,
      colours,
      reset: reset === 'all',
    });
    response.setHeader('X-Orbis-Colours-Revision', coloursRevision(saved));
    return saved;
  }
}
