import { Body, Controller, ForbiddenException, Header, HttpCode, Injectable, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { ConfigurationService } from '@/core/config/configuration.service';
import { TransferIngress } from '../host-transfer/transfer-ingress';
import { assertPrivateTransferPeer } from '../host-transfer/transfer-peer';
import { ClusterPlatformAccessService } from './cluster-platform-access';
import { ClusterStateService } from './cluster-state.service';
import { ClusterSyncService } from './cluster-sync.service';
import { ClusterService } from './cluster.service';
import { privateAddress, privateLanRequired } from './cluster-transport';

@Injectable()
export class ClusterIngress {
  constructor(
    private readonly config: ConfigurationService,
    private readonly managed: TransferIngress,
  ) {}

  async address(request: Request, browser = false) {
    if (!browser && ['origin', 'cookie', 'sec-fetch-site', 'authorization'].some((name) => request.headers[name] !== undefined))
      throw new ForbiddenException('Only a paired server can use this route.');
    try {
      const forwarded = request.headers['x-forwarded-for'] !== undefined || request.headers['x-forwarded-proto'] !== undefined;
      const own = forwarded ? await this.managed.addresses(request.socket.remoteAddress ?? '') : [];
      assertPrivateTransferPeer(request, [...this.config.get('traefik').trustedProxyIps, ...own], true, privateAddress);
      return (request.ip ?? '').replace(/^::ffff:/i, '');
    } catch {
      throw new ForbiddenException(privateLanRequired);
    }
  }
}

@Controller('cluster')
export class ClusterPeerController {
  constructor(
    private readonly ingress: ClusterIngress,
    private readonly state: ClusterStateService,
    private readonly cluster: ClusterService,
    private readonly sync: ClusterSyncService,
    private readonly access: ClusterPlatformAccessService,
  ) {}

  @Post('peer')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async peer(@Req() request: Request, @Body() raw: unknown) {
    await this.ingress.address(request);
    return this.state.receive('/api/cluster/peer', raw, (identity, body) => this.cluster.peer(identity, body));
  }

  @Post('settings-sync/peer')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async settings(@Req() request: Request, @Body() raw: unknown) {
    await this.ingress.address(request);
    return this.state.receive('/api/cluster/settings-sync/peer', raw, (identity, body) => this.sync.peer(identity, body));
  }

  @Post('platform-access/peer')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async platform(@Req() request: Request, @Body() raw: unknown) {
    await this.ingress.address(request);
    return this.state.receive('/api/cluster/platform-access/peer', raw, (identity, body) => this.access.peer(identity, body));
  }
}
