import { isRecord } from '@/common/values';
import {
  type ArgumentsHost,
  Body,
  BadRequestException,
  Catch,
  Controller,
  type ExceptionFilter,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  Post,
  Req,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { ConfigurationService } from '@/core/config/configuration.service';
import { TransferIngress } from '../host-transfer/transfer-ingress';
import { assertPrivateTransferPeer } from '../host-transfer/transfer-peer';
import { SESSION_COOKIE_NAME } from '@/common/constants';
import { AuthGuard } from '../auth/auth.guard';
import { HostUpdatesGuard } from '../host-updates/host-updates.guard';
import { digest, pairingMessages } from './cluster-transport';
import { ClusterPairingService } from './cluster-pairing.service';

export function pairingInput(request: Request, body: Record<string, unknown>) {
  if (!isRecord(body)) {
    request.body = {};
    throw new BadRequestException('Provide only the requested pairing details.');
  }
  const input = { ...body };
  for (const key of Object.keys(body)) delete body[key];
  request.body = {};
  return input;
}

@Catch()
export class ClusterPairingExceptionFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const status = error instanceof HttpException ? error.getStatus() : 503;
    const supplied = error instanceof HttpException ? error.getResponse() : undefined;
    const message =
      typeof supplied === 'string' ? supplied : supplied && typeof supplied === 'object' && 'message' in supplied ? supplied.message : undefined;
    // Keep private pairing errors out of the client response.
    response.status(status).json({
      statusCode: status,
      message:
        status >= 500 && message !== 'The pairing code could not be saved. Check server storage permissions and free space.'
          ? pairingMessages.uncertain
          : message,
    });
  }
}

@Controller('cluster/pairing')
@UseFilters(ClusterPairingExceptionFilter)
export class ClusterPairingController {
  constructor(
    private readonly pairing: ClusterPairingService,
    private readonly config: ConfigurationService,
    private readonly managed: TransferIngress,
  ) {}

  private async ingress(request: Request) {
    try {
      const forwarded = request.headers['x-forwarded-for'] !== undefined || request.headers['x-forwarded-proto'] !== undefined;
      const own = forwarded ? await this.managed.addresses(request.socket.remoteAddress ?? '') : [];
      assertPrivateTransferPeer(request, [...this.config.get('traefik').trustedProxyIps, ...own]);
    } catch {
      throw new ForbiddenException(pairingMessages.ingress);
    }
  }

  private async actor(request: Request) {
    await this.ingress(request);
    const session: unknown = request.dashboardSessionId ?? request.cookies?.[SESSION_COOKIE_NAME];
    if (request.authMethod !== 'session' || !request.user?.operator || typeof session !== 'string' || !/^[a-f0-9-]{36}$/.test(session))
      throw new ForbiddenException('An operator session is required for pairing.');
    return { userId: request.user.id, session: digest(session) };
  }

  private async serverChannel(request: Request) {
    await this.ingress(request);
    if (request.headers.origin || request.headers.cookie || request.headers['sec-fetch-site'])
      throw new ForbiddenException('Use HTTPS for account pairing.');
  }

  @Get('access')
  @UseGuards(AuthGuard, HostUpdatesGuard)
  async access(@Req() request: Request) {
    try {
      await this.ingress(request);
      return { available: true };
    } catch {
      return { available: false, message: pairingMessages.ingress };
    }
  }

  @Post('connect')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @UseGuards(AuthGuard, HostUpdatesGuard)
  async connect(@Req() request: Request, @Body() body: Record<string, unknown>) {
    const input = pairingInput(request, body);
    return this.pairing.connect(input, await this.actor(request));
  }

  @Post('complete')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @UseGuards(AuthGuard, HostUpdatesGuard)
  async complete(@Req() request: Request, @Body() body: Record<string, unknown>) {
    const input = pairingInput(request, body);
    return this.pairing.complete(input, await this.actor(request));
  }

  @Post('challenge')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async challenge(@Req() request: Request, @Body() body: Record<string, unknown>) {
    const input = pairingInput(request, body);
    await this.serverChannel(request);
    return this.pairing.challenge(input);
  }

  @Post('authorize')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async authorize(@Req() request: Request, @Body() body: Record<string, unknown>) {
    const input = pairingInput(request, body);
    await this.serverChannel(request);
    return this.pairing.authorize(input);
  }
}
