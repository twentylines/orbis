import { ConfigurationService } from '@/core/config/configuration.service';
import { UserRepository } from '@/modules/user/user.repository';
import { AssistantService } from './modules/assistant/assistant.service';
import { Optional, Body, Controller, ForbiddenException, Get, Header, Param, Patch, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AppContextDto, NetworkChangeDto, UpdatedSettingsDto, UserSettingsBody, UserContextDto } from './app.dto';
import { AppService } from './app.service';
import { AppsService } from './modules/apps/apps.service';
import { AuthGuard } from './modules/auth/auth.guard';
import { setupCodeNeeded } from './modules/auth/setup-code';
import { MarketplaceService } from './modules/marketplace/marketplace.service';
import { NetworkSettingsService } from './modules/network-settings/network-settings.service';
import type { UserDto } from './modules/user/dto/user.dto';
import { ApiHeader, ApiResponse } from '@nestjs/swagger';

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly userRepository: UserRepository,
    private readonly configuration: ConfigurationService,
    private readonly appsService: AppsService,
    private readonly marketplaceService: MarketplaceService,
    private readonly network: NetworkSettingsService,
    @Optional() private readonly assistant?: AssistantService,
  ) {}

  @Get('/user-context')
  @ApiResponse({ type: UserContextDto })
  async userContext(@Req() req: Request) {
    const { guestDashboard, allowAutoThemes, themeColor, themeBase, localDomain, sslPort } = this.configuration.get('userSettings');
    const version = this.appService.getVersion();
    const operator = await this.userRepository.getFirstOperator();

    return UserContextDto.parse(
      {
        isLoggedIn: Boolean(req.user),
        isConfigured: Boolean(operator),
        isGuestDashboardEnabled: guestDashboard,
        allowAutoThemes,
        themeColor,
        themeBase,
        version,
        localDomain,
        sslPort,
        ...(!operator && (await setupCodeNeeded()) && { setupCode: true }),
      },
      { reportOnly: true },
    );
  }

  @Get('/app-context')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  @ApiHeader({ name: 'X-Orbis-Context', required: false, description: 'Use desktop for local context with empty catalogue and update count fields.' })
  @ApiResponse({ type: AppContextDto })
  async appContext(@Req() req: Request) {
    const version = this.appService.getVersion();
    const { userSettings } = this.configuration.getConfig();
    const assistantReady = req.user?.operator === true && req.authMethod === 'session' && (await this.assistant?.available().catch(() => false));
    const context = { version, userSettings, user: req.user as UserDto, ...(assistantReady && { assistantReady }) };

    if (req.headers['x-orbis-context'] === 'desktop') {
      return AppContextDto.parse({ ...context, apps: [], updatesAvailable: 0 }, { reportOnly: true });
    }

    void this.appService.refreshReleaseNews();
    const [apps, installedApps] = await Promise.all([this.marketplaceService.getAvailableApps(), this.appsService.getInstalledApps()]);
    const updatesAvailable = installedApps.filter(({ app, metadata }) => {
      return Number(app.version) < Number(metadata?.latestVersion ?? 0) && app.status !== 'updating';
    });

    return AppContextDto.parse({ ...context, apps, updatesAvailable: updatesAvailable.length }, { reportOnly: true });
  }

  @Patch('/user-settings')
  @UseGuards(AuthGuard)
  @ApiResponse({ type: UpdatedSettingsDto })
  async updateUserSettings(@Req() req: Request, @Body() body: UserSettingsBody) {
    if (req.authMethod !== 'session' || req.user?.operator !== true)
      throw new ForbiddenException('An operator session is required to change server settings.');
    return this.network.save(body);
  }

  /** The page that asks may have an address without a session by now. Only whoever made the change knows its identifier. */
  @Get('/user-settings/network/:id')
  @ApiResponse({ type: NetworkChangeDto })
  async networkChange(@Req() req: Request, @Param('id') id: string) {
    const change = await this.network.status(id);
    const reason = req.authMethod === 'session' && req.user?.operator ? change.reason : null;
    return NetworkChangeDto.parse({ ...change, reason }, { reportOnly: true });
  }

  @Patch('/acknowledge-welcome')
  @UseGuards(AuthGuard)
  async acknowledgeWelcome(@Req() req: Request) {
    if (!req.user) {
      return;
    }

    await this.userRepository.updateUser(req.user.id, { hasSeenWelcome: true });
  }
}
