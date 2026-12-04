import { LoggerService } from '@/core/logger/logger.service';
import { Test } from '@nestjs/testing';
import { type INestApplication, type NestMiddleware, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AuthGuard } from '../../auth/auth.guard';
import { SystemController } from '../system.controller';
import { SystemService } from '../system.service';
import { OrbisReleaseService } from '../orbis-release.service';
import { OrbisReleaseChannelsService } from '../orbis-release-channels.service';
import { ContainerTelemetryService } from '../container-telemetry.service';
import { MetricHistoryService } from '../metric-history.service';
import { HostTelemetryService } from '../host-telemetry.service';
import { HostProcessesService } from '../host-processes.service';
import { HostSensorsService } from '../host-sensors.service';
import { HostDeviceHistoryService } from '../host-device-history.service';
import { DriveHealthService } from '../drive-health.service';
import { SentinelService } from '../sentinel.service';
import { SentinelReleasesService } from '../sentinel-releases.service';
import { InstalledSoftwareService } from '../installed-software.service';

describe('SystemController certificate security', () => {
  let app: INestApplication;
  const systemService = mock<SystemService>();
  const orbisReleases = mock<OrbisReleaseService>();
  const releaseChannels = mock<OrbisReleaseChannelsService>();
  const logger = mock<LoggerService>();
  const containers = mock<ContainerTelemetryService>();
  const history = mock<MetricHistoryService>();
  const host = mock<HostTelemetryService>();
  const processes = mock<HostProcessesService>();
  const sensors = mock<HostSensorsService>();
  const hostHistory = mock<HostDeviceHistoryService>();
  const drives = mock<DriveHealthService>();
  const sentinel = mock<SentinelService>();
  const sentinelReleases = mock<SentinelReleasesService>();
  const installedSoftware = mock<InstalledSoftwareService>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SystemController],
      providers: [
        AuthGuard,
        { provide: ContainerTelemetryService, useValue: containers },
        { provide: MetricHistoryService, useValue: history },
        { provide: HostTelemetryService, useValue: host },
        { provide: HostProcessesService, useValue: processes },
        { provide: HostSensorsService, useValue: sensors },
        { provide: HostDeviceHistoryService, useValue: hostHistory },
        { provide: DriveHealthService, useValue: drives },
        { provide: SentinelService, useValue: sentinel },
        { provide: SentinelReleasesService, useValue: sentinelReleases },
        { provide: InstalledSoftwareService, useValue: installedSoftware },
        { provide: OrbisReleaseService, useValue: orbisReleases },
        { provide: OrbisReleaseChannelsService, useValue: releaseChannels },
        {
          provide: SystemService,
          useValue: systemService,
        },
        {
          provide: LoggerService,
          useValue: logger,
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.getHttpAdapter().getInstance().set('trust proxy', true);
    app.use(((req, _res, next) => {
      if (req.headers.authorization === 'Bearer cli-token') {
        req.user = { id: 1 };
      } else if (req.headers.authorization === 'Bearer synthetic-operator') {
        req.user = { id: 2, operator: true };
      } else if (req.headers.authorization === 'Bearer synthetic-operator-session') {
        req.user = { id: 2, operator: true };
        req.authMethod = 'session';
      }
      next();
    }) as NestMiddleware['use']);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    systemService.getLocalCertificate.mockReset();
    orbisReleases.latest.mockReset();
    drives.read.mockReset();
    sentinel.read.mockReset();
    sentinel.readRecoveryAccess.mockReset();
    sentinel.readSecondaryRecoveryStatus.mockReset();
    sentinelReleases.list.mockReset();
    releaseChannels.read.mockReset().mockResolvedValue({ version: 1, channel: 'stable', revision: 'a65a9a64-f57e-4c73-9dc8-8d35d0b5b5a1' });
    releaseChannels.status.mockReset().mockResolvedValue({
      phase: 'development',
      current: 'nightly',
      revision: 'a65a9a64-f57e-4c73-9dc8-8d35d0b5b5a1',
      installedVersion: 'v0.1.0-beta.90',
      requiresStableInstall: true,
      channels: [
        { id: 'stable', available: true },
        { id: 'nightly', available: true },
      ],
    });
  });

  it('authenticates recovery access and serves the fixed observation without caching', async () => {
    const endpoint = '/system/sentinel/recovery-access';
    const access = { state: 'configured', portalUrl: 'https://recovery.example/sentinel/recovery/', unitState: 'unknown' } as const;
    sentinel.readRecoveryAccess.mockResolvedValue(access);
    expect((await request(app.getHttpServer()).get(endpoint)).status).toBe(401);
    expect(sentinel.readRecoveryAccess).not.toHaveBeenCalled();
    const response = await request(app.getHttpServer()).get(endpoint).set('Authorization', 'Bearer cli-token');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual(access);
    expect(sentinel.readRecoveryAccess).toHaveBeenCalledExactlyOnceWith();
    expect(sentinel.read).not.toHaveBeenCalled();
  });

  it('returns only the sanitized enrollment phase to an authenticated operator', async () => {
    const endpoint = '/system/sentinel/recovery-access';
    const access = { state: 'configured', portalUrl: 'https://recovery.example/sentinel/recovery/', unitState: 'active' } as const;
    sentinel.readRecoveryAccess.mockResolvedValue({ ...access, enrollment: 'key-prepared' });
    const member = await request(app.getHttpServer()).get(endpoint).set('Authorization', 'Bearer cli-token');
    const operator = await request(app.getHttpServer()).get(endpoint).set('Authorization', 'Bearer synthetic-operator');
    expect(member.body).toEqual(access);
    expect(operator.body).toEqual({ ...access, enrollment: 'key-prepared' });
  });

  it('only checks Tailscale recovery for an authenticated operator and allows an authorized LAN connection', async () => {
    const endpoint = '/system/sentinel/tailscale-recovery-status';
    const status = { state: 'available-on-tailnet', url: 'https://recovery.example.ts.net:9443/sentinel/recovery/' } as const;
    sentinel.readSecondaryRecoveryStatus.mockResolvedValue(status);
    expect((await request(app.getHttpServer()).get(endpoint)).status).toBe(401);
    expect((await request(app.getHttpServer()).get(endpoint).set('Authorization', 'Bearer cli-token')).status).toBe(403);
    expect(sentinel.readSecondaryRecoveryStatus).not.toHaveBeenCalled();
    const operator = await request(app.getHttpServer())
      .get(endpoint)
      .set('Authorization', 'Bearer synthetic-operator-session')
      .set('X-Forwarded-Host', '192.168.1.5')
      .set('X-Forwarded-Proto', 'http');
    expect(operator.status).toBe(200);
    expect(operator.headers['cache-control']).toBe('private, no-store');
    expect(operator.body).toEqual(status);
    expect(sentinel.readSecondaryRecoveryStatus).toHaveBeenCalledExactlyOnceWith();
    expect(sentinel.readRecoveryAccess).not.toHaveBeenCalled();
  });

  it('requires a same-origin HTTPS Main operator session for both fixed recovery handoffs', async () => {
    sentinel.recoveryKeyHandoff.mockResolvedValue({ state: 'acknowledged' });
    for (const action of ['save-key', 'confirm-key'] as const) {
      const endpoint = `/system/sentinel/enrollment/${action}`;
      for (const [token, protocol, origin] of [
        ['synthetic-operator', 'https', 'https://main.example'],
        ['cli-token', 'https', 'https://main.example'],
        ['synthetic-operator-session', 'http', 'http://main.example'],
        ['synthetic-operator-session', 'https', 'https://other.example'],
      ] as const) {
        const refused = await request(app.getHttpServer())
          .post(endpoint)
          .set('Authorization', `Bearer ${token}`)
          .set('X-Forwarded-Host', 'main.example')
          .set('X-Forwarded-Proto', protocol)
          .set('Origin', origin)
          .send({});
        expect(refused.status).toBe(403);
      }
      const accepted = await request(app.getHttpServer())
        .post(endpoint)
        .set('Authorization', 'Bearer synthetic-operator-session')
        .set('X-Forwarded-Host', 'main.example')
        .set('X-Forwarded-Proto', 'https')
        .set('Origin', 'https://main.example')
        .send({});
      expect(accepted.status).toBe(200);
      expect(accepted.headers['cache-control']).toBe('no-store');
    }
    expect(sentinel.recoveryKeyHandoff.mock.calls).toEqual([
      ['save', {}],
      ['confirm', {}],
    ]);
  });

  it('authenticates independent Sentinel release discovery before any upstream request', async () => {
    const catalog = { schema: 'orbis.sentinel-releases.v1' as const, channel: 'nightly' as const, releases: [], truncated: false };
    sentinelReleases.list.mockResolvedValue(catalog);
    expect((await request(app.getHttpServer()).get('/system/sentinel-releases?channel=nightly')).status).toBe(401);
    expect(sentinelReleases.list).not.toHaveBeenCalled();
    const response = await request(app.getHttpServer()).get('/system/sentinel-releases?channel=nightly').set('Authorization', 'Bearer cli-token');
    expect(response.status).toBe(200);
    expect(response.body).toEqual(catalog);
    expect(sentinelReleases.list).toHaveBeenCalledWith('nightly');
  });

  it('defaults Sentinel discovery to Stable independently from the Orbis channel', async () => {
    sentinelReleases.list.mockResolvedValue({ schema: 'orbis.sentinel-releases.v1', channel: 'stable', releases: [], truncated: false });
    const response = await request(app.getHttpServer()).get('/system/sentinel-releases').set('Authorization', 'Bearer cli-token');
    expect(response.status).toBe(200);
    expect(sentinelReleases.list).toHaveBeenCalledWith('stable');
    expect(releaseChannels.read).not.toHaveBeenCalled();
  });

  it('rejects unknown and repeated Sentinel release channels before discovery', async () => {
    for (const query of ['channel=development', 'channel=stable&channel=nightly']) {
      const response = await request(app.getHttpServer()).get(`/system/sentinel-releases?${query}`).set('Authorization', 'Bearer cli-token');
      expect(response.status).toBe(400);
      expect(response.body.message).toBe('Choose a valid Sentinel release channel.');
    }
    expect(sentinelReleases.list).not.toHaveBeenCalled();
  });

  it('keeps a failed Sentinel catalog explicit instead of claiming no updates', async () => {
    sentinelReleases.list.mockRejectedValue(new ServiceUnavailableException('Sentinel releases could not be checked right now.'));
    const response = await request(app.getHttpServer()).get('/system/sentinel-releases').set('Authorization', 'Bearer cli-token');
    expect(response.status).toBe(503);
    expect(response.body.message).toBe('Sentinel releases could not be checked right now.');
    expect(response.body).not.toHaveProperty('releases');
  });

  it('authenticates Sentinel status and preserves explicit unavailability', async () => {
    const status = { available: false, installedVersion: null, availableVersion: null, state: 'unknown' as const };
    sentinel.read.mockResolvedValue(status);
    expect((await request(app.getHttpServer()).get('/system/sentinel')).status).toBe(401);
    expect(sentinel.read).not.toHaveBeenCalled();
    const response = await request(app.getHttpServer()).get('/system/sentinel').set('Authorization', 'Bearer cli-token');
    expect(response.status).toBe(200);
    expect(response.body).toEqual(status);
    expect(sentinel.read).toHaveBeenCalledOnce();
  });

  it('allows unauthenticated certificate downloads', async () => {
    systemService.getLocalCertificate.mockResolvedValue('test-certificate');

    const response = await request(app.getHttpServer()).get('/system/certificate');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/x-pem-file');
    expect(response.headers['content-disposition']).toBe('attachment; filename=cert.pem');
    expect(response.text).toBe('test-certificate');
  });

  it('allows authenticated certificate downloads', async () => {
    systemService.getLocalCertificate.mockResolvedValue('test-certificate');

    const response = await request(app.getHttpServer()).get('/system/certificate').set('Authorization', 'Bearer cli-token');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/x-pem-file');
    expect(response.headers['content-disposition']).toBe('attachment; filename=cert.pem');
    expect(response.text).toBe('test-certificate');
  });

  it('returns a clear unavailable response when no public certificate is configured', async () => {
    systemService.getLocalCertificate.mockRejectedValue(new NotFoundException('The local HTTPS certificate is not available.'));
    const response = await request(app.getHttpServer()).get('/system/certificate');
    expect(response.status).toBe(404);
    expect(response.body.message).toBe('The local HTTPS certificate is not available.');
    expect(response.headers['content-disposition']).toBeUndefined();
  });

  it('does not read physical drive health for unauthenticated requests', async () => {
    expect((await request(app.getHttpServer()).get('/system/drives')).status).toBe(401);
    expect(drives.read).not.toHaveBeenCalled();
    drives.read.mockResolvedValue({ available: false, reason: 'Host service is unavailable.' });
    const response = await request(app.getHttpServer()).get('/system/drives').set('Authorization', 'Bearer cli-token');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ available: false, reason: 'Host service is unavailable.' });
    expect(drives.read).toHaveBeenCalledOnce();
  });

  it('requires authentication for telemetry', async () => {
    const denied = await request(app.getHttpServer()).get('/system/telemetry');
    expect(denied.status).toBe(401);

    systemService.getTelemetry.mockResolvedValue({
      sampledAt: '2026-10-15T00:00:00.000Z',
      cpu: { scope: 'runtime', totalPercent: 0, perCorePercent: [], uptimeSeconds: 0 },
      memory: { scope: 'host-proc', totalBytes: null, availableBytes: null, swapTotalBytes: null, swapFreeBytes: null },
      filesystems: [],
      network: [],
    });
    const allowed = await request(app.getHttpServer()).get('/system/telemetry').set('Authorization', 'Bearer cli-token');
    expect(allowed.status).toBe(200);
    expect(allowed.body.cpu.scope).toBe('runtime');
  });
  it('requires authentication before reading Docker containers', async () => {
    expect((await request(app.getHttpServer()).get('/system/containers')).status).toBe(401);
    expect(containers.read).not.toHaveBeenCalled();
    containers.read.mockResolvedValue({ sampledAt: new Date().toISOString(), available: true, containers: [], omitted: 0 });
    expect((await request(app.getHttpServer()).get('/system/containers').set('Authorization', 'Bearer cli-token')).status).toBe(200);
    expect(containers.read).toHaveBeenCalledOnce();
  });

  it('requires authentication before reading host devices', async () => {
    expect((await request(app.getHttpServer()).get('/system/host-telemetry')).status).toBe(401);
    expect(host.read).not.toHaveBeenCalled();
    host.read.mockResolvedValue({ available: false, reason: 'Collecting host readings.' });
    const result = await request(app.getHttpServer()).get('/system/host-telemetry').set('Authorization', 'Bearer cli-token');
    expect(result.status).toBe(200);
    expect(result.body.reason).toBe('Collecting host readings.');
    expect(host.read).toHaveBeenCalledOnce();
  });

  it('requires authentication before reading host processes', async () => {
    expect((await request(app.getHttpServer()).get('/system/host-processes')).status).toBe(401);
    expect(processes.read).not.toHaveBeenCalled();
    processes.read.mockResolvedValue({ available: false, reason: 'Collecting process readings.' });
    const result = await request(app.getHttpServer()).get('/system/host-processes').set('Authorization', 'Bearer cli-token');
    expect(result.status).toBe(200);
    expect(result.body.reason).toBe('Collecting process readings.');
    expect(processes.read).toHaveBeenCalledOnce();
  });

  it('authenticates sensor reads before calling the fixed helper operation', async () => {
    expect((await request(app.getHttpServer()).get('/system/host-sensors?path=/etc/shadow')).status).toBe(401);
    expect(sensors.read).not.toHaveBeenCalled();
    sensors.read.mockResolvedValue({ available: false, reason: 'Collecting sensor readings.' });
    const result = await request(app.getHttpServer()).get('/system/host-sensors').set('Authorization', 'Bearer cli-token');
    expect(result.status).toBe(200);
    expect(result.body.reason).toBe('Collecting sensor readings.');
    expect(sensors.read).toHaveBeenCalledOnce();
    expect(sensors.read).toHaveBeenCalledWith();
  });

  it.each([
    ['v4.12.0', '4.12.0'],
    ['4.12.0', '4.12.0'],
    [undefined, null],
  ])('requires authentication for build metadata and reports compatibility for %s', async (installed, compatibility) => {
    vi.stubEnv('TIPI_VERSION', installed);
    try {
      const denied = await request(app.getHttpServer()).get('/system/build');
      expect(denied.status).toBe(401);

      const allowed = await request(app.getHttpServer()).get('/system/build').set('Authorization', 'Bearer cli-token');
      expect(allowed.status).toBe(200);
      expect(allowed.body.version).toBe(process.env.ORBIS_VERSION || 'development');
      expect(allowed.body.runtipiCompatibility).toBe(compatibility);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('authenticates installed host software reads and returns only the fixed projection', async () => {
    const endpoint = '/system/installed-software?path=unrelated';
    expect((await request(app.getHttpServer()).get(endpoint)).status).toBe(401);
    expect(installedSoftware.read).not.toHaveBeenCalled();
    const versions = { osName: 'Debian GNU/Linux 13', osVersion: '13', dockerVersion: '29.2.1' };
    installedSoftware.read.mockResolvedValue(versions);
    const response = await request(app.getHttpServer()).get(endpoint).set('Authorization', 'Bearer cli-token');
    expect(response.status).toBe(200);
    expect(response.body).toEqual(versions);
    expect(installedSoftware.read).toHaveBeenCalledExactlyOnceWith();
  });

  it('limits Docker integration inventory to the operator and forbids caching', async () => {
    const endpoint = '/system/docker-integrations?path=unrelated';
    expect((await request(app.getHttpServer()).get(endpoint)).status).toBe(401);
    expect((await request(app.getHttpServer()).get(endpoint).set('Authorization', 'Bearer cli-token')).status).toBe(403);
    expect(installedSoftware.readIntegrations).not.toHaveBeenCalled();
    const snapshot = { dockerVersion: null, dockerReachable: false, containers: null };
    installedSoftware.readIntegrations.mockResolvedValue(snapshot);
    const response = await request(app.getHttpServer()).get(endpoint).set('Authorization', 'Bearer synthetic-operator-session');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.body).toEqual(snapshot);
    expect(installedSoftware.readIntegrations).toHaveBeenCalledExactlyOnceWith();
  });

  it('authenticates host history before validating bounded logical lookups', async () => {
    expect((await request(app.getHttpServer()).get('/system/host-history?device=disk:../../etc/passwd')).status).toBe(401);
    expect(hostHistory.read).not.toHaveBeenCalled();
    for (const query of [
      'range=forever',
      'range=5m&range=7d',
      'device=disk:../../etc/passwd',
      'device=disk:sda&device=disk:sdb',
      'device=network:',
    ]) {
      expect((await request(app.getHttpServer()).get(`/system/host-history?${query}`).set('Authorization', 'Bearer cli-token')).status).toBe(400);
    }
    expect(hostHistory.read).not.toHaveBeenCalled();
    expect(
      (await request(app.getHttpServer()).get('/system/host-history?range=24h&device=network:eth0:1').set('Authorization', 'Bearer cli-token'))
        .status,
    ).toBe(200);
    expect(hostHistory.read).toHaveBeenLastCalledWith('24h', { kind: 'network', name: 'eth0:1' });
    expect((await request(app.getHttpServer()).get('/system/host-history').set('Authorization', 'Bearer cli-token')).status).toBe(200);
    expect(hostHistory.read).toHaveBeenLastCalledWith('1h', null);
  });

  it('requires authentication and an allowlisted metric history range', async () => {
    expect((await request(app.getHttpServer()).get('/system/history?range=7d')).status).toBe(401);
    expect(history.read).not.toHaveBeenCalled();
    expect((await request(app.getHttpServer()).get('/system/history?range=forever').set('Authorization', 'Bearer cli-token')).status).toBe(400);
    expect((await request(app.getHttpServer()).get('/system/history?range=5m&range=7d').set('Authorization', 'Bearer cli-token')).status).toBe(400);
    expect((await request(app.getHttpServer()).get('/system/history?range=7d').set('Authorization', 'Bearer cli-token')).status).toBe(200);
    expect(history.read).toHaveBeenCalledWith('7d');
  });

  it('requires authentication for the cached Orbis changelog', async () => {
    const denied = await request(app.getHttpServer()).get('/system/orbis-release');
    expect(denied.status).toBe(401);
    expect(orbisReleases.latest).not.toHaveBeenCalled();

    orbisReleases.latest.mockResolvedValue({
      tag: 'v0.1.0-beta.8',
      publishedAt: '2026-10-15T02:18:39Z',
      body: '# Orbis beta 8',
      url: 'https://github.com/twentylines/orbis/releases/tag/v0.1.0-beta.8',
      imageManifestUrl: 'https://github.com/twentylines/orbis/releases/download/v0.1.0-beta.8/release-manifest.json',
    });
    const allowed = await request(app.getHttpServer()).get('/system/orbis-release').set('Authorization', 'Bearer cli-token');
    expect(allowed.status).toBe(200);
    expect(allowed.body.tag).toBe('v0.1.0-beta.8');
  });

  it('reports the persisted development release channel only to authenticated sessions', async () => {
    expect((await request(app.getHttpServer()).get('/system/orbis-release-channels')).status).toBe(401);
    const result = await request(app.getHttpServer()).get('/system/orbis-release-channels').set('Authorization', 'Bearer cli-token');
    expect(result.status).toBe(200);
    expect(releaseChannels.status).toHaveBeenCalledOnce();
    expect(result.body).toEqual({
      phase: 'development',
      current: 'nightly',
      revision: 'a65a9a64-f57e-4c73-9dc8-8d35d0b5b5a1',
      installedVersion: 'v0.1.0-beta.90',
      requiresStableInstall: true,
      channels: [
        { id: 'stable', available: true },
        { id: 'nightly', available: true },
      ],
    });
  });

  it('rejects unknown or repeated channel queries before release discovery', async () => {
    orbisReleases.latest.mockReset();
    orbisReleases.listPublished.mockReset();
    orbisReleases.history.mockReset();
    for (const endpoint of ['orbis-release', 'orbis-releases', 'orbis-release-history']) {
      for (const query of ['channel=unknown', 'channel=stable&channel=nightly']) {
        expect((await request(app.getHttpServer()).get(`/system/${endpoint}?${query}`).set('Authorization', 'Bearer cli-token')).status).toBe(400);
      }
    }
    expect(orbisReleases.latest).not.toHaveBeenCalled();
    expect(orbisReleases.listPublished).not.toHaveBeenCalled();
    expect(orbisReleases.history).not.toHaveBeenCalled();
    orbisReleases.latest.mockResolvedValue(null);
    orbisReleases.listPublished.mockResolvedValue({ releases: [], complete: true });
    orbisReleases.history.mockResolvedValue({ releases: [], complete: true, truncated: false });
    expect((await request(app.getHttpServer()).get('/system/orbis-release?channel=nightly').set('Authorization', 'Bearer cli-token')).status).toBe(
      200,
    );
    expect((await request(app.getHttpServer()).get('/system/orbis-releases?channel=nightly').set('Authorization', 'Bearer cli-token')).status).toBe(
      200,
    );
    expect(
      (
        await request(app.getHttpServer())
          .get('/system/orbis-release-history?installed=v0.1.0-beta.87&target=v0.1.0-beta.90&channel=nightly')
          .set('Authorization', 'Bearer cli-token')
      ).status,
    ).toBe(200);
    expect(orbisReleases.latest).toHaveBeenCalledWith('nightly');
    expect(orbisReleases.listPublished).toHaveBeenCalledWith('nightly');
    expect(orbisReleases.history).toHaveBeenCalledWith('v0.1.0-beta.87', 'v0.1.0-beta.90', 'nightly');
    expect(releaseChannels.read).not.toHaveBeenCalled();

    expect((await request(app.getHttpServer()).get('/system/orbis-release').set('Authorization', 'Bearer cli-token')).status).toBe(200);
    expect(orbisReleases.latest).toHaveBeenLastCalledWith('stable');
    expect(releaseChannels.read).toHaveBeenCalledOnce();
  });
  it('serializes no Stable release as literal JSON null through the actual HTTP adapter', async () => {
    orbisReleases.latest.mockResolvedValue(null);
    const response = await request(app.getHttpServer()).get('/system/orbis-release').set('Authorization', 'Bearer cli-token');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.text).toBe('null');
    expect(response.body).toBeNull();
    await expect(new Response(response.text, { status: response.status }).json()).resolves.toBeNull();
    expect(orbisReleases.latest).toHaveBeenCalledOnce();
    expect(orbisReleases.latest).toHaveBeenCalledWith('stable');
  });
  it('preserves a non-null latest release JSON payload and explicit channel', async () => {
    const release = {
      tag: 'v0.1.0-beta.122',
      publishedAt: null,
      body: '# Release',
      url: 'https://github.com/twentylines/orbis/releases/tag/v0.1.0-beta.122',
      imageManifestUrl: null,
    };
    orbisReleases.latest.mockResolvedValue(release);
    const response = await request(app.getHttpServer()).get('/system/orbis-release?channel=nightly').set('Authorization', 'Bearer cli-token');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body).toEqual(release);
    expect(orbisReleases.latest).toHaveBeenCalledWith('nightly');
    expect(releaseChannels.read).not.toHaveBeenCalled();
  });
  it('keeps genuine release-fetch failures as errors and authenticates before nullable discovery', async () => {
    orbisReleases.latest.mockRejectedValue(new ServiceUnavailableException('Orbis releases are temporarily unavailable.'));
    expect((await request(app.getHttpServer()).get('/system/orbis-release')).status).toBe(401);
    expect(orbisReleases.latest).not.toHaveBeenCalled();
    const response = await request(app.getHttpServer()).get('/system/orbis-release').set('Authorization', 'Bearer cli-token');
    expect(response.status).toBe(503);
    expect(response.body.message).toBe('Orbis releases are temporarily unavailable.');
    expect(response.text).not.toBe('null');
  });

  it('requires authentication for the published catalogue and included changelogs', async () => {
    orbisReleases.listPublished.mockReset();
    orbisReleases.history.mockReset();
    expect((await request(app.getHttpServer()).get('/system/orbis-releases')).status).toBe(401);
    expect((await request(app.getHttpServer()).get('/system/orbis-release-history?installed=v0.1.0-beta.87&target=v0.1.0-beta.90')).status).toBe(401);
    expect(orbisReleases.listPublished).not.toHaveBeenCalled();
    expect(orbisReleases.history).not.toHaveBeenCalled();
    orbisReleases.listPublished.mockResolvedValue({ releases: [], complete: true });
    orbisReleases.history.mockResolvedValue({ releases: [], complete: true, truncated: false });
    expect((await request(app.getHttpServer()).get('/system/orbis-releases').set('Authorization', 'Bearer cli-token')).status).toBe(200);
    expect(
      (
        await request(app.getHttpServer())
          .get('/system/orbis-release-history?installed=v0.1.0-beta.87&target=v0.1.0-beta.90&channel=nightly')
          .set('Authorization', 'Bearer cli-token')
      ).status,
    ).toBe(200);
    expect(orbisReleases.history).toHaveBeenCalledWith('v0.1.0-beta.87', 'v0.1.0-beta.90', 'nightly');
  });
});
