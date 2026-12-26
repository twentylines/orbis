import { randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { castAppUrn } from '@/common/helpers/app-helpers';
import { SHA256 } from '@/common/values';
import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  Inject,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiExcludeController } from '@nestjs/swagger';
import type Dockerode from 'dockerode';
import type { Request } from 'express';
import { AppEmbeddingService, embeddingUrl } from '../apps/app-embedding.service';
import { AppsRepository } from '../apps/apps.repository';
import { AuthGuard, getRequestOrigin } from '../auth/auth.guard';
import { readForwardAuthAccount } from '../auth/browser-session';
import { appContainers } from '../docker/app-containers';
import { DOCKERODE } from '../docker/docker.module';
import { readHostSocket } from '../system/host-socket';
import { UserRepository } from '../user/user.repository';
import { DockerAppsService } from './docker-apps.service';

type Grant = { session: string; user: number; allowed: () => Promise<boolean>; until: number };

@ApiExcludeController()
@Controller('app-windows')
export class AppWindowsController {
  private readonly grants = new Map<string, Grant>();

  constructor(
    private readonly embedding: AppEmbeddingService,
    private readonly apps: AppsRepository,
    private readonly independent: DockerAppsService,
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    private readonly configuration: ConfigurationService,
    private readonly cache: CacheService,
    private readonly users: UserRepository,
  ) {}

  @Get('access')
  @SkipThrottle()
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async access(@Headers('x-orbis-window-key') key: string) {
    const grant = this.grants.get(key);
    if (
      !grant ||
      grant.until <= Date.now() ||
      readForwardAuthAccount(this.cache, grant.session) !== grant.user ||
      (await this.users.getUserDtoById(grant.user))?.operator !== true ||
      !(await grant.allowed())
    ) {
      this.grants.delete(key);
      throw new ForbiddenException();
    }
    grant.until = Date.now() + 15 * 60_000;
  }

  @Post()
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'no-store')
  async open(@Req() request: Request, @Query('urn') id: string, @Query('destination') destination: string) {
    const parent = embeddingUrl(getRequestOrigin(request), true);
    const target = embeddingUrl(destination);
    const session = request.dashboardSessionId;
    const user = request.user?.id;
    const { internalIp: ip, userSettings: settings } = this.configuration.getConfig();
    if (
      !session ||
      request.authMethod !== 'session' ||
      !user ||
      request.user?.operator !== true ||
      !parent ||
      !target ||
      typeof id !== 'string' ||
      !isIPv4(ip) ||
      ![ip, settings.domain, settings.localDomain].includes(parent.hostname) ||
      ![ip, parent.hostname].includes(target.hostname) ||
      ![ip, '0.0.0.0', ''].includes(settings.listenIp ?? '')
    )
      throw new ForbiddenException();
    const https = parent.protocol === 'https:';
    const dashboard = https ? settings.sslPort : settings.port;
    const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    if (
      (!https && target.protocol === 'https:') ||
      parent.origin !== new URL(`${parent.protocol}//${parent.hostname}:${dashboard}`).origin ||
      port === settings.port ||
      port === settings.sslPort
    )
      throw new ForbiddenException();
    let container: string | undefined;
    let allowed: Grant['allowed'];
    const group = /^docker:([a-f0-9]{64}):(\d+)$/.exec(id);
    if (group?.[1] && Number(group[2]) === port) {
      const check = await this.independent.checkWindow(group[1], target.href, parent.origin);
      if (
        check.status !== 'blocked' ||
        !['local-certificate', 'mixed-content', 'x-frame-options-deny', 'x-frame-options-sameorigin', 'csp-frame-ancestors'].includes(check.reason)
      )
        throw new ForbiddenException();
      container = await this.independent.webContainer(group[1], target);
      allowed = async () => (await this.independent.read()).apps.some((app) => app.id === group[1] && app.webUrls?.includes(target.href));
    } else {
      let urn: ReturnType<typeof castAppUrn>;
      try {
        urn = castAppUrn(id);
      } catch {
        throw new ForbiddenException();
      }
      const check = await this.embedding.check(urn, target, parent);
      if (
        check.status !== 'blocked' ||
        !['local-certificate', 'mixed-content', 'x-frame-options-deny', 'x-frame-options-sameorigin', 'csp-frame-ancestors'].includes(check.reason)
      )
        throw new ForbiddenException();
      const current = await this.apps.getAppByUrn(urn);
      if (!current || !current.openPort || current.enableAuth || current.status !== 'running') throw new ForbiddenException();
      const { own } = await appContainers(this.docker, urn, AbortSignal.timeout(2000));
      container = own.find(
        (row) =>
          row.State === 'running' &&
          row.Ports.some((binding) => binding.Type === 'tcp' && binding.PublicPort === port && [ip, '0.0.0.0'].includes(binding.IP ?? '')),
      )?.Id;
      allowed = async () => {
        const app = await this.apps.getAppByUrn(urn);
        return (
          !!app &&
          app.id === current.id &&
          app.status === 'running' &&
          !app.enableAuth &&
          app.openPort === current.openPort &&
          app.port === current.port
        );
      };
    }
    if (!container || !SHA256.test(container)) throw new ForbiddenException();
    for (const [key, grant] of this.grants) if (grant.until <= Date.now()) this.grants.delete(key);
    if (this.grants.size >= 512) throw new ServiceUnavailableException();
    const key = randomBytes(32).toString('hex');
    this.grants.set(key, { session, user, allowed, until: Date.now() + 30_000 });
    try {
      const result = await readHostSocket(
        process.env.ORBIS_HOST_SOCKET,
        '/v1/app-windows',
        (value) => value,
        () => undefined,
        {
          key,
          ip,
          container,
          port,
          secure: target.protocol === 'https:',
          dashboard,
          https,
          hostname: parent.hostname,
          source: target.origin,
          path: target.pathname + target.search + target.hash,
        },
      );
      if (!result) throw new ServiceUnavailableException();
      return result;
    } catch {
      this.grants.delete(key);
      throw new ServiceUnavailableException();
    }
  }
}
