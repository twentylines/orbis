import { AuthGuard } from '@/modules/auth/auth.guard';
import { Body, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Param, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ThemeFrameworkInstallService } from './theme-framework-install.service';

@Controller('theme-framework')
@UseGuards(AuthGuard)
export class ThemeFrameworkInstallController {
  constructor(private readonly packages: ThemeFrameworkInstallService) {}

  private account(request: Request) {
    if (request.authMethod !== 'session' || request.user?.operator !== true || !request.user.id)
      throw new ForbiddenException('An operator session is required.');
    return request.user.id;
  }

  @Get('installed')
  @Header('Cache-Control', 'private, no-store')
  listInstalledFrameworkThemes(@Req() request: Request) {
    return this.packages.list(this.account(request));
  }

  @Get('appearance')
  @Header('Cache-Control', 'private, no-store')
  readFrameworkAppearance(@Req() request: Request) {
    return this.packages.readAppearance(this.account(request));
  }

  @Put('appearance')
  @Header('Cache-Control', 'private, no-store')
  selectFrameworkAppearance(@Req() request: Request, @Body() body: unknown) {
    return this.packages.selectAppearance(this.account(request), body);
  }

  @Post('packages/:id/:version/install')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  installFrameworkTheme(@Req() request: Request, @Param('id') id: string, @Param('version') version: string) {
    return this.packages.install(this.account(request), id, version);
  }

  @Post('installed/:id/:version/rollback')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  rollbackFrameworkTheme(@Req() request: Request, @Param('id') id: string, @Param('version') version: string) {
    return this.packages.rollback(this.account(request), id, version);
  }

  @Delete('installed/:id/:version')
  @Header('Cache-Control', 'private, no-store')
  removeFrameworkTheme(@Req() request: Request, @Param('id') id: string, @Param('version') version: string) {
    return this.packages.remove(this.account(request), id, version);
  }

  @Get('installed/:id/:version')
  @Header('Cache-Control', 'private, no-store')
  readInstalledFrameworkTheme(@Req() request: Request, @Param('id') id: string, @Param('version') version: string) {
    return this.packages.document(this.account(request), id, version);
  }

  @Get('installed/:id/:version/settings')
  @Header('Cache-Control', 'private, no-store')
  readFrameworkThemeSettings(@Req() request: Request, @Param('id') id: string, @Param('version') version: string) {
    return this.packages.settings(this.account(request), id, version);
  }

  @Put('installed/:id/:version/settings')
  @Header('Cache-Control', 'private, no-store')
  saveFrameworkThemeSettings(@Req() request: Request, @Param('id') id: string, @Param('version') version: string, @Body() body: unknown) {
    return this.packages.saveSettings(this.account(request), id, version, body);
  }

  @Get('installed/:id/:version/assets/:asset')
  async readFrameworkThemeAsset(
    @Req() request: Request,
    @Res() response: Response,
    @Param('id') id: string,
    @Param('version') version: string,
    @Param('asset') asset: string,
  ) {
    const result = await this.packages.asset(this.account(request), id, version, asset);
    response.set({
      'Content-Type': result.mime,
      'Content-Length': String(result.data.length),
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      ETag: `"${result.digest}"`,
    });
    response.send(result.data);
  }
}
