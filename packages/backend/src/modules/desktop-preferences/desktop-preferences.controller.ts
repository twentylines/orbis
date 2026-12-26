import { AuthGuard } from '@/modules/auth/auth.guard';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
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
import type { Request, Response } from 'express';
import { DesktopPreferencesDto } from './desktop-preferences.dto';
import { DesktopPreferencesService } from './desktop-preferences.service';
import { DesktopWallpaperService, WALLPAPER_LIMIT } from './desktop-wallpaper.service';
import { LOOK_STEP_HEADER, LookChangesService } from './look-changes.service';

@Controller('desktop-preferences')
@UseGuards(AuthGuard)
export class DesktopPreferencesController {
  constructor(
    private readonly preferences: DesktopPreferencesService,
    private readonly wallpapers: DesktopWallpaperService,
    private readonly changes: LookChangesService,
  ) {}

  /** What assistants changed about the look of this account, the newest first. */
  @Get('changes')
  @Header('Cache-Control', 'private, no-store')
  async lookChanges(@Req() request: Request) {
    if (!request.user?.id) throw new UnauthorizedException();
    return { steps: await this.changes.read(request.user.id) };
  }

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
    const snapshot = await this.preferences.clientSnapshot(request.user.id);
    response.setHeader('X-Orbis-Reset-Generation', snapshot.generation ?? 'none');
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Orbis-Preference-Capabilities', 'workspace-layout-v1 toolbar-order-v1');
    return snapshot.preferences;
  }

  @Put()
  @ApiResponse({ type: DesktopPreferencesDto })
  put(
    @Req() request: Request,
    @Body() body: DesktopPreferencesDto,
    @Headers('x-orbis-reset-generation') generation?: string,
    @Headers('x-orbis-unsplash-selection') expectedSelection?: string,
    @Headers(LOOK_STEP_HEADER) step?: string,
  ) {
    const id = request.user?.id;
    if (!id) throw new UnauthorizedException();
    const record = (before: object, after: object) => this.changes.record(id, step, { preferences: before }, { preferences: after });
    return this.preferences.write(id, body, generation ?? null, expectedSelection, request.agent ? record : undefined);
  }
}
