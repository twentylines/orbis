import { createHmac } from 'node:crypto';
import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, Injectable, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard, getRequestOrigin } from '../auth/auth.guard';
import {
  PlatformAccessService,
  transportDestinations,
  type PrivateTransport,
  type TransportEndpoint,
} from '../platform-access/platform-access.service';
import { pairedClusterCertificate } from './cluster-certificate';
import { ClusterStateService, type ClusterPeer } from './cluster-state.service';
import { clusterRequest, digest, equalSecret, signedHeaders } from './cluster-transport';

const protocol = 'orbis.cluster.platform-access.response.v1';
const requestBody = { version: 1, action: 'read-platform-apps' };
type ProofContext = { memberId: string; adminId: string; nonce: string; secret: string };
type AppAccess = { state: 'ready'; url: string; reason: null } | { state: 'unavailable'; url: null; reason: string };
type ServerAccess = { dashboardUrl: string; apps: Record<string, AppAccess> } & Partial<
  Record<`${PrivateTransport}Endpoints`, Record<string, TransportEndpoint<PrivateTransport>[]>>
>;
const transports = ['tcp', 'udp'] as const;
type ClusterAccess = { version: 1; servers: Record<string, ServerAccess> };
const unavailable = (reason: string): AppAccess => ({ state: 'unavailable', url: null, reason });
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const knownReasons = new Set(['not-configured', 'offline', 'route-conflict', 'no-web-interface', 'app-stopped', 'checking', 'auth-required']);
const maxApps = 2048;

function tailnetUrl(value: unknown, dashboard = false) {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('https://') || /[^!-~]|\\/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.port === '0' || url.pathname.startsWith('//')) return null;
  if (dashboard && (url.pathname !== '/' || url.search || url.hash)) return null;
  const host = url.hostname;
  if (
    host.split('.').length < 4 ||
    !host.endsWith('.ts.net') ||
    host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    return null;
  return url;
}

const tailnet = (url: URL) => url.hostname.slice(url.hostname.indexOf('.') + 1);

function responseProof(context: ProofContext, body: object, payload: string) {
  const { memberId, adminId, nonce, secret } = context;
  const message = JSON.stringify([protocol, memberId, adminId, nonce, digest(JSON.stringify(body)), digest(payload)]);
  return createHmac('sha256', secret).update(message).digest('hex');
}

export function signPeerPlatformAccess(context: ProofContext, body: object, payload: unknown) {
  const encoded = JSON.stringify(payload);
  return { protocol, payload: encoded, signature: responseProof(context, body, encoded) };
}

export function verifyPeerPlatformAccess(value: unknown, context: ProofContext, body: object): unknown {
  if (
    !object(value) ||
    value.protocol !== protocol ||
    typeof value.payload !== 'string' ||
    typeof value.signature !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.signature) ||
    value.payload.length > 1_500_000 ||
    !equalSecret(value.signature, responseProof(context, body, value.payload))
  )
    return null;
  try {
    return JSON.parse(value.payload) as unknown;
  } catch {
    return null;
  }
}

export function projectPairedPlatformAccess(local: ServerAccess, responses: ReadonlyMap<string, unknown>): ClusterAccess {
  const localDashboard = tailnetUrl(local.dashboardUrl, true);
  if (!localDashboard) return { version: 1, servers: {} };

  const servers = new Map<string, { dashboard: URL; apps: Record<string, unknown>; response: Record<string, unknown> }>();
  const reservedHosts = new Set([localDashboard.hostname]);
  const occupiedByLocal = new Set([localDashboard.hostname]);
  for (const app of Object.values(local.apps)) {
    const url = app.state === 'ready' ? tailnetUrl(app.url) : null;
    if (url) {
      occupiedByLocal.add(url.hostname);
      reservedHosts.add(url.hostname);
    }
  }
  for (const transport of transports) {
    for (const endpoints of Object.values(local[`${transport}Endpoints`] ?? {})) {
      for (const { host } of endpoints) {
        occupiedByLocal.add(host);
        reservedHosts.add(host);
      }
    }
  }
  const dashboardOwners = new Map<string, number>();
  for (const [id, response] of responses) {
    if (!object(response) || response.version !== 1 || !object(response.apps) || Object.keys(response.apps).length > maxApps) continue;
    const dashboard = tailnetUrl(response.dashboardUrl, true);
    if (!dashboard || tailnet(dashboard) !== tailnet(localDashboard)) continue;
    servers.set(id, { dashboard, apps: response.apps, response });
    reservedHosts.add(dashboard.hostname);
    dashboardOwners.set(dashboard.hostname, (dashboardOwners.get(dashboard.hostname) ?? 0) + 1);
  }

  const appOwners = new Map<string, { apps: Record<string, AppAccess>; urn: string }>();
  const verified = new Map<string, ServerAccess>();
  for (const [id, server] of servers) {
    const { hostname } = server.dashboard;
    if (occupiedByLocal.has(hostname) || dashboardOwners.get(hostname) !== 1) continue;
    const apps: Record<string, AppAccess> = {};
    verified.set(id, { dashboardUrl: server.dashboard.href, apps });
    for (const [urn, app] of Object.entries(server.apps)) {
      if (urn.length > 256 || !/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(urn) || !object(app)) continue;
      if (app.state === 'unavailable' && app.url === null && typeof app.reason === 'string' && knownReasons.has(app.reason)) {
        apps[urn] = unavailable(app.reason);
        continue;
      }
      const url = app.state === 'ready' && app.reason === null ? tailnetUrl(app.url) : null;
      if (!url || reservedHosts.has(url.hostname) || tailnet(url) !== tailnet(localDashboard)) {
        apps[urn] = unavailable('route-conflict');
        continue;
      }
      const owner = appOwners.get(url.hostname);
      if (owner) {
        owner.apps[owner.urn] = unavailable('route-conflict');
        apps[urn] = unavailable('route-conflict');
      } else {
        appOwners.set(url.hostname, { apps, urn });
        apps[urn] = { state: 'ready', url: url.href, reason: null };
      }
    }
  }
  for (const host of appOwners.keys()) reservedHosts.add(host);
  for (const transport of transports) {
    const field = `${transport}Endpoints` as const;
    const owners = new Map<string, { server: ServerAccess; urn: string }>();
    for (const [id, projected] of verified) {
      const server = servers.get(id);
      if (!server) continue;
      for (const [urn, endpoints] of transportDestinations(server.response, server.dashboard, reservedHosts, transport)) {
        const app = projected.apps[urn];
        const host = endpoints[0]?.host;
        if (!app || !host || app.reason === 'app-stopped' || app.reason === 'auth-required') continue;
        if (transport === 'tcp' && !host.startsWith(app.reason === 'no-web-interface' ? 'orbis-app-' : 'orbis-tcp-')) continue;
        const owner = owners.get(host);
        if (owner) {
          const previous = owner.server[field];
          if (previous) {
            delete previous[owner.urn];
            if (!Object.keys(previous).length) delete owner.server[field];
          }
          continue;
        }
        projected[field] ??= {};
        projected[field][urn] = endpoints;
        owners.set(host, { server: projected, urn });
      }
    }
  }
  return { version: 1, servers: Object.fromEntries(verified) };
}

@Injectable()
export class ClusterPlatformAccessService {
  private pending?: Promise<ClusterAccess>;

  constructor(
    private readonly state: ClusterStateService,
    private readonly access: PlatformAccessService,
  ) {}

  async peer(headers: Record<string, unknown>, body: Record<string, unknown>) {
    if (Object.keys(body).length !== 2 || body.version !== requestBody.version || body.action !== requestBody.action)
      throw new BadRequestException('Unsupported private app route request.');
    const authority = await this.state.authorizeMembership(headers, body);
    const status = await this.access.status(undefined);
    const launches = await this.access.launches(tailnetUrl(status.dashboardUrl, true)?.origin);
    const current = await this.state.read();
    if (
      current.role !== 'member' ||
      current.id !== authority.memberId ||
      current.admin?.id !== authority.adminId ||
      !equalSecret(current.admin.secret, authority.secret)
    )
      throw new ForbiddenException('The server pairing changed.');
    return signPeerPlatformAccess(authority, body, { ...launches, dashboardUrl: status.dashboardUrl });
  }

  async paired(origin: string | undefined) {
    const status = await this.access.status(origin);
    if (status.mode !== 'tailscale' || !status.dashboardUrl) return { version: 1 as const, servers: {} };
    const membership = await this.state.read();
    if (membership.role !== 'admin' || !membership.peers.length) return { version: 1 as const, servers: {} };
    const pending =
      this.pending ??
      this.readPaired(membership.id, membership.peers, status.dashboardUrl).finally(() => {
        this.pending = undefined;
      });
    this.pending = pending;
    return pending;
  }

  private async readPaired(adminId: string, peers: ClusterPeer[], dashboardUrl: string) {
    const responses = await Promise.all(peers.map(async (peer) => [peer, await this.readPeer(adminId, peer)] as const));
    const [local, status] = await Promise.all([this.access.launches(tailnetUrl(dashboardUrl, true)?.origin), this.access.status(undefined)]);
    const current = await this.state.read();
    if (current.role !== 'admin' || current.id !== adminId || status.dashboardUrl !== dashboardUrl) return { version: 1 as const, servers: {} };
    const authorized = new Map(current.peers.map((peer) => [peer.id, peer]));
    return projectPairedPlatformAccess(
      { ...local, dashboardUrl },
      new Map(
        responses.flatMap(([peer, response]) => {
          const paired = authorized.get(peer.id);
          return paired &&
            paired.url === peer.url &&
            paired.insecureLan === peer.insecureLan &&
            paired.tls?.sha256 === peer.tls?.sha256 &&
            equalSecret(paired.secret, peer.secret)
            ? [[peer.id, response]]
            : [];
        }),
      ),
    );
  }

  private async readPeer(adminId: string, peer: ClusterPeer) {
    const headers = signedHeaders(adminId, peer.secret, JSON.stringify(requestBody));
    try {
      const response = await clusterRequest<unknown>(
        peer.url,
        '/api/cluster/platform-access/peer',
        requestBody,
        headers,
        peer.insecureLan,
        pairedClusterCertificate(adminId, peer),
      );
      return verifyPeerPlatformAccess(response, { adminId, memberId: peer.id, secret: peer.secret, nonce: headers['x-orbis-nonce'] }, requestBody);
    } catch {
      // Older versions and unreachable peers leave ordinary inventory reads available.
      return null;
    }
  }
}

@Controller('cluster/platform-access')
export class ClusterPlatformAccessController {
  constructor(private readonly access: ClusterPlatformAccessService) {}

  @Get('apps')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  paired(@Req() request: Request) {
    if (request.authMethod !== 'session') throw new ForbiddenException('Sign in to read paired private app addresses.');
    return this.access.paired(getRequestOrigin(request));
  }

  @Post('peer')
  @Header('Cache-Control', 'private, no-store')
  peer(@Req() request: Request, @Body() body: Record<string, unknown>) {
    if (!object(body)) throw new BadRequestException('Invalid private app route request.');
    return this.access.peer(request.headers, body);
  }
}
