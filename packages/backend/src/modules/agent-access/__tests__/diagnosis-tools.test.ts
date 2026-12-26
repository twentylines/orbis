import { Readable } from 'node:stream';
import type Dockerode from 'dockerode';
import type { ContainerReading, ContainerTelemetry } from '@runtipi/common/schemas';
import { fromPartial } from '@total-typescript/shoehorn';
import { describe, expect, it, vi } from 'vitest';
import type { LoggerService } from '@/core/logger/logger.service';
import type { DockerService } from '../../docker/docker.service';
import type { I18nService } from '../../i18n/i18n.service';
import type { AgentApi } from '../agent-api';
import { checkInput } from '../agent-input';
import { agentTools } from '../agent-tools';
import { exitCodeMeaning, extractErrorLines } from '../diagnosis-tools';
import { McpService } from '../mcp.service';

type Fixture = {
  app?: Record<string, unknown> | null;
  info?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  installed?: { app: Record<string, unknown>; info: Record<string, unknown>; metadata: Record<string, unknown> }[];
  containers?: ContainerReading[];
  containersAvailable?: boolean;
  omitted?: number;
  tasks?: Record<string, unknown>[];
  load?: Record<string, unknown> | null;
  dockerList?: Dockerode.ContainerInfo[];
  inspections?: Record<string, Partial<Dockerode.ContainerInspectInfo> | Error>;
  containerLogs?: Record<string, string | Buffer | Error>;
  composeLog?: string;
  since?: number;
};

function frameDockerLog(lines: string, streamType: 1 | 2 = 2): Buffer {
  const payload = Buffer.from(lines, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function makeDocker(fixture: Fixture): Dockerode {
  const list =
    fixture.dockerList ??
    fixture.containers?.map((item) => ({
      Id: item.id,
      Names: [item.name],
      State: item.state,
      Labels: { 'runtipi.appurn': item.appUrn },
    })) ??
    [];
  const inspections = fixture.inspections ?? {};
  const logs = fixture.containerLogs ?? {};
  return {
    listContainers: vi.fn(async () => list),
    getContainer: vi.fn((id: string) => ({
      inspect: vi.fn(async () => {
        const value = inspections[id];
        if (value instanceof Error) throw value;
        if (!value) throw new Error(`no such container ${id}`);
        return value;
      }),
      logs: vi.fn(async () => {
        const value = logs[id];
        if (value instanceof Error) throw value;
        return value ?? '';
      }),
    })),
    modem: {
      dial: vi.fn((opts: { path: string; options: { since: number } }, cb: (err: Error | null, res?: Readable) => void) => {
        fixture.since = opts.options.since;
        const id = /\/containers\/([^/]+)\/logs/.exec(opts.path)?.[1] ?? '';
        const value = logs[id];
        if (value instanceof Error) {
          cb(value);
          return;
        }
        const payload = value === undefined ? Buffer.alloc(0) : Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
        cb(null, Readable.from([payload]));
      }),
    },
  } as unknown as Dockerode;
}

async function runDiagnosis(input: Record<string, unknown>, fixture: Fixture, options?: { withoutDocker?: boolean }) {
  const urn = typeof input.app === 'string' ? input.app : 'demo:runtipi';
  const appPayload = {
    app:
      fixture.app === undefined
        ? {
            id: 1,
            status: 'running',
            version: 1,
            port: 8080,
            openPort: true,
            exposed: false,
            exposedLocal: true,
            localSubdomain: 'demo-runtipi',
            domain: null,
            pendingRestart: false,
            config: {},
          }
        : fixture.app,
    info: {
      urn,
      name: 'Demo',
      port: 8080,
      form_fields: [],
      ...fixture.info,
    },
    metadata: {
      latestVersion: 1,
      localSubdomain: 'demo-runtipi',
      ...fixture.metadata,
    },
  };
  const telemetry: ContainerTelemetry = {
    sampledAt: '2026-12-26T12:00:00.000Z',
    available: fixture.containersAvailable ?? true,
    containers: fixture.containers ?? [],
    omitted: 0,
  };
  const api = fromPartial<AgentApi>({
    call: vi.fn(async () => ({ userSettings: { internalIp: '10.1.2.3', localDomain: 'orbis.local', sslPort: 443 } })),
    get: vi.fn(async (route: string) => {
      if (route === '/system/platform-access/apps') return { apps: { [urn]: { state: 'ready', url: 'https://test.ts.net:10001/' } } };
      if (route === '/apps/:urn') return appPayload;
      if (route === '/apps/installed') return { installed: fixture.installed ?? [], omitted: fixture.omitted };
      if (route === '/system/containers') return telemetry;
      if (route === '/tasks') return { tasks: fixture.tasks ?? [] };
      if (route === '/system/load') {
        if (fixture.load === null) throw new Error('unavailable');
        return fixture.load ?? { diskUsed: 40, diskSize: 500, percentUsed: 8, memoryTotal: 16, percentUsedMemory: 35 };
      }
      throw new Error(`unexpected route ${route}`);
    }),
  });
  const docker = options?.withoutDocker ? undefined : makeDocker(fixture);
  const tool = agentTools.diagnose_app;
  if (!tool) throw new Error('diagnose_app not registered');
  const checked = checkInput(input, tool.input ?? {}, tool.required);
  const composeLogs = vi.fn(async () => ({ text: fixture.composeLog ?? '', truncated: false }));
  const result = (await tool.run(checked, fromPartial({ api, logs: composeLogs, docker }))) as Record<string, unknown>;
  for (const match of JSON.stringify(result).matchAll(/"next":"([^"]+)"/g)) expect(Object.hasOwn(agentTools, String(match[1]))).toBe(true);
  return result;
}

function makeReading(overrides: Partial<ContainerReading>): ContainerReading {
  return {
    id: 'c-web',
    name: 'demo_runtipi-web-1',
    appUrn: 'demo:runtipi',
    service: 'web',
    state: 'running',
    health: 'healthy',
    readiness: {
      failingStreak: 0,
      lastCheckExitCode: 0,
      lastCheckAt: '2026-12-26T11:59:50.000Z',
      intervalSeconds: 30,
      startPeriodSeconds: 10,
      oomKilled: false,
      restartCount: 0,
      lastCheckIssue: null,
      healthcheckPort: null,
      configuredPort: null,
    },
    cpuPercent: 1.5,
    memoryBytes: 64 * 1024 * 1024,
    memoryLimitBytes: 512 * 1024 * 1024,
    receivedBytes: 1000,
    transmittedBytes: 1000,
    blockReadBytes: 0,
    blockWriteBytes: 0,
    statsAvailable: true,
    ...overrides,
  };
}

function makeState(overrides: Partial<Dockerode.ContainerInspectInfo['State']> = {}): Dockerode.ContainerInspectInfo['State'] {
  return {
    Status: 'running',
    Running: true,
    Paused: false,
    Restarting: false,
    OOMKilled: false,
    Dead: false,
    Pid: 123,
    ExitCode: 0,
    Error: '',
    StartedAt: '2026-12-26T10:00:00.000Z',
    FinishedAt: '0001-01-01T00:00:00Z',
    Health: {
      Status: 'healthy',
      FailingStreak: 0,
      Log: [{ Start: '2026-12-26T11:59:49Z', End: '2026-12-26T11:59:50Z', ExitCode: 0, Output: 'OK\n' }],
    },
    ...overrides,
  };
}

function makeInspect(overrides: Partial<Dockerode.ContainerInspectInfo> = {}): Partial<Dockerode.ContainerInspectInfo> {
  return {
    RestartCount: 0,
    State: makeState(),
    Config: fromPartial<Dockerode.ContainerInspectInfo['Config']>({
      Tty: false,
      Labels: { 'com.docker.compose.service': 'web', 'runtipi.appurn': 'demo:runtipi', 'runtipi.managed': 'true' },
      Env: ['PORT=8080'],
    }),
    HostConfig: fromPartial<Dockerode.ContainerInspectInfo['HostConfig']>({ Memory: 512 * 1024 * 1024 }),
    ...overrides,
  };
}

describe('diagnose_app', () => {
  it('separates a requested stop from crashes, even after earlier failures', async () => {
    const app = { status: 'stopped' };
    const tasks = [
      { appUrn: 'demo:runtipi', id: 'stop', status: 'succeeded', action: 'stop', finishedAt: '2026-12-26T10:00:00Z' },
      {
        appUrn: 'demo:runtipi',
        id: 'bad',
        status: 'failed',
        action: 'start',
        error: 'Port 443 is already in use',
        finishedAt: '2026-12-25T10:00:00Z',
      },
    ];
    const result = await runDiagnosis({ app: 'demo:runtipi' }, { app, tasks });
    expect(result).toMatchObject({
      intentional: true,
      causes: [],
      healthy: null,
      stoppedAt: '2026-12-26T10:00:00Z',
      summary: 'It was stopped on request. It did not crash.',
    });
    expect(JSON.stringify(result)).not.toMatch(/unknown/i);
    expect(result.next).toBeUndefined();
    expect(await runDiagnosis({}, { installed: [{ app, info: { urn: 'demo:runtipi' }, metadata: {} }], tasks })).toMatchObject({
      unhealthyCount: 0,
      stoppedCount: 1,
      stopped: [{ app: 'demo:runtipi', summary: 'It was stopped on request. It did not crash.' }],
    });
  });

  it('ends a Docker read even if the transport ignores cancellation', async () => {
    const api = fromPartial<AgentApi>({
      get: async (route: string) => (route === '/apps/:urn' ? { app: { status: 'running' }, metadata: {}, info: { urn: 'demo:runtipi' } } : {}),
    });
    const docker = fromPartial<Dockerode>({ listContainers: vi.fn(() => new Promise(() => {})), getContainer: vi.fn() });
    const result = await agentTools.diagnose_app?.run({ app: 'demo:runtipi' }, fromPartial({ api, docker }));
    expect(result).toMatchObject({ partial: true, healthy: null });
  }, 6000);

  it('reports a healthy app with its address state and ignores superseded historical task failures', async () => {
    const result = await runDiagnosis(
      { app: 'jellyfin:runtipi' },
      {
        app: {
          id: 5,
          status: 'running',
          version: 3,
          port: 8096,
          openPort: true,
          exposed: true,
          domain: 'media.home.test',
          exposedLocal: true,
          localSubdomain: 'jellyfin',
          enableAuth: false,
          pendingRestart: false,
          config: {},
        },
        info: { urn: 'jellyfin:runtipi', name: 'Jellyfin', port: 8096 },
        containers: [makeReading({ id: 'jf-1', name: 'jellyfin', appUrn: 'jellyfin:runtipi', service: 'jellyfin' })],
        inspections: { 'jf-1': makeInspect() },
        tasks: [
          {
            id: 't-old',
            appUrn: 'jellyfin:runtipi',
            action: 'start',
            status: 'failed',
            finishedAt: '2026-12-20T10:00:00.000Z',
            error: 'Port 8096 is already in use.',
          },
          {
            id: 't-new',
            appUrn: 'jellyfin:runtipi',
            action: 'start',
            status: 'succeeded',
            finishedAt: '2026-12-26T10:00:00.000Z',
          },
        ],
      },
    );

    expect(result).toMatchObject({
      app: 'jellyfin:runtipi',
      name: 'Jellyfin',
      status: 'running',
      healthy: true,
      addresses: [
        { url: 'http://10.1.2.3:8096/' },
        { url: 'https://demo-runtipi.orbis.local/' },
        { url: 'https://media.home.test/' },
        { url: 'https://test.ts.net:10001/' },
      ],
      causes: [],
    });
    expect(result.next).toBeUndefined();
    expect(result.containers).toMatchObject([
      {
        name: 'jellyfin',
        state: 'running',
        since: '2026-12-26T10:00:00.000Z',
        restartCount: 0,
        health: { status: 'healthy', lastOutput: 'OK' },
        memory: { usedBytes: 64 * 1024 * 1024, limitBytes: 512 * 1024 * 1024 },
      },
    ]);
  });

  it('treats finished Umbrel init helpers as healthy and supports custom apps', async () => {
    const umbrel = await runDiagnosis(
      { app: 'mempool:umbrel' },
      {
        info: { urn: 'mempool:umbrel', name: 'Mempool', catalog_format: 'umbrel' },
        containers: [
          makeReading({ id: 'u-web', name: 'mempool_web', appUrn: 'mempool:umbrel', service: 'web', health: 'not-configured' }),
          makeReading({ id: 'u-init', name: 'mempool_init', appUrn: 'mempool:umbrel', service: 'init', state: 'exited', finished: true }),
        ],
        inspections: {
          'u-web': makeInspect({
            State: { ...makeState(), Health: undefined },
          }),
          'u-init': makeInspect({
            State: {
              ...makeState(),
              Status: 'exited',
              Running: false,
              ExitCode: 0,
              FinishedAt: '2026-12-26T10:00:05.000Z',
              Health: undefined,
            },
          }),
        },
      },
    );

    expect(umbrel.healthy).toBe(true);
    expect(umbrel.summary).toBe('The containers are running. No health checks are configured.');
    expect((umbrel.containers as Record<string, unknown>[]).find((c) => c.id === 'u-init')).toMatchObject({ finishedHelper: true });

    const custom = await runDiagnosis(
      { app: 'my-service:_user' },
      {
        app: { id: 9, status: 'stopped', port: 9000, openPort: true, exposed: false, exposedLocal: false, pendingRestart: false, config: {} },
        info: { urn: 'my-service:_user', name: 'My Service' },
        tasks: [
          {
            id: 't-port',
            appUrn: 'my-service:_user',
            action: 'start',
            status: 'failed',
            finishedAt: '2026-12-26T12:00:00.000Z',
            error: 'Port 9000 is already in use.',
          },
        ],
      },
    );
    expect(custom.causes).toMatchObject([{ code: 'port_in_use', next: 'set_app_overrides' }]);
  });

  it('diagnoses port_in_use from task failure', async () => {
    const result = await runDiagnosis(
      { app: 'pihole:runtipi' },
      {
        app: { id: 2, status: 'stopped', port: 53, openPort: true, exposed: false, exposedLocal: false, pendingRestart: false, config: {} },
        info: { urn: 'pihole:runtipi', name: 'Pi-hole' },
        tasks: [
          {
            id: 'task-port',
            appUrn: 'pihole:runtipi',
            action: 'start',
            status: 'failed',
            phase: 'starting',
            finishedAt: '2026-12-26T11:55:00.000Z',
            error: 'Error response from daemon: Bind for 0.0.0.0:53 failed: port is already allocated',
          },
        ],
      },
    );

    expect(result.healthy).toBe(false);
    expect(result.lastFailedTask).toMatchObject({ action: 'start', status: 'failed', reason: expect.stringContaining('port is already allocated') });
    expect(result.causes).toMatchObject([{ code: 'port_in_use', next: 'change_app_settings' }]);
    expect(result.next).toBe('change_app_settings');
  });

  it('diagnoses disk_full from container logs and server load', async () => {
    const result = await runDiagnosis(
      { app: 'nextcloud:runtipi' },
      {
        containers: [makeReading({ id: 'nc-1', name: 'nextcloud', appUrn: 'nextcloud:runtipi', service: 'app', state: 'exited' })],
        inspections: {
          'nc-1': makeInspect({
            RestartCount: 4,
            State: {
              ...makeState(),
              Status: 'exited',
              Running: false,
              ExitCode: 1,
              FinishedAt: '2026-12-26T11:50:00.000Z',
              Health: undefined,
            },
          }),
        },
        containerLogs: {
          'nc-1': frameDockerLog('2026-12-26T11:49:59Z ERROR write failed: ENOSPC: no space left on device, write\n'),
        },
        load: { diskUsed: 500, diskSize: 500, percentUsed: 100 },
      },
    );

    expect(result.causes).toMatchObject([
      {
        code: 'disk_full',
        next: 'disk_use',
        evidence: expect.arrayContaining([expect.stringContaining('no space left on device'), expect.stringContaining('100% full')]),
      },
    ]);
  });

  it('diagnoses permission_denied (no access to a folder)', async () => {
    const result = await runDiagnosis(
      { app: 'syncthing:runtipi' },
      {
        containers: [makeReading({ id: 'st-1', name: 'syncthing', appUrn: 'syncthing:runtipi', service: 'syncthing', state: 'restarting' })],
        inspections: {
          'st-1': makeInspect({
            RestartCount: 5,
            State: { ...makeState(), Status: 'restarting', Running: true, Restarting: true, ExitCode: 1, Health: undefined },
          }),
        },
        containerLogs: {
          'st-1': 'ERROR: mkdir /var/syncthing/config: permission denied\nERROR: mkdir /var/syncthing/config: permission denied\n',
        },
      },
    );

    expect(result.causes).toMatchObject([
      {
        code: 'permission_denied',
        next: 'set_app_overrides',
        evidence: [expect.stringContaining('permission denied')],
      },
    ]);
    expect((result.containers as { errorLines?: { line: string; count: number }[] }[])[0]?.errorLines).toEqual([
      { line: 'ERROR: mkdir /var/syncthing/config: permission denied', count: 2 },
    ]);
  });

  it('diagnoses missing_variable from logs and missing required form fields', async () => {
    const result = await runDiagnosis(
      { app: 'ghost:runtipi' },
      {
        app: { id: 3, status: 'running', port: 2368, openPort: true, exposed: false, exposedLocal: false, pendingRestart: false, config: {} },
        info: {
          urn: 'ghost:runtipi',
          name: 'Ghost',
          form_fields: [
            { env_variable: 'MAIL_HOST', type: 'text', required: true },
            { env_variable: 'AUTO_SECRET', type: 'random', required: true },
          ],
        },
        containers: [makeReading({ id: 'gh-1', name: 'ghost', appUrn: 'ghost:runtipi', service: 'ghost', state: 'exited' })],
        inspections: {
          'gh-1': makeInspect({
            RestartCount: 3,
            State: {
              ...makeState(),
              Status: 'exited',
              Running: false,
              ExitCode: 1,
              FinishedAt: '2026-12-26T11:40:00.000Z',
              Health: undefined,
            },
          }),
        },
        containerLogs: {
          'gh-1': 'FATAL: Required environment variable JWT_SECRET is not set\n',
        },
      },
    );

    expect(result.causes).toMatchObject([
      {
        code: 'missing_variable',
        next: 'change_app_settings',
        evidence: expect.arrayContaining([expect.stringContaining('JWT_SECRET'), expect.stringContaining('MAIL_HOST')]),
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('AUTO_SECRET');
  });

  it('diagnoses database_unreachable when db container fails and app cannot connect', async () => {
    const result = await runDiagnosis(
      { app: 'immich:runtipi' },
      {
        info: { urn: 'immich:runtipi', name: 'Immich' },
        containers: [
          makeReading({ id: 'im-app', name: 'immich-server', appUrn: 'immich:runtipi', service: 'server', state: 'restarting' }),
          makeReading({ id: 'im-db', name: 'immich-postgres', appUrn: 'immich:runtipi', service: 'postgres', state: 'exited' }),
        ],
        inspections: {
          'im-app': makeInspect({
            RestartCount: 6,
            State: { ...makeState(), Status: 'restarting', Running: true, Restarting: true, ExitCode: 1, Health: undefined },
            Config: fromPartial<Dockerode.ContainerInspectInfo['Config']>({ Tty: false, Labels: { 'com.docker.compose.service': 'server' } }),
          }),
          'im-db': makeInspect({
            RestartCount: 2,
            State: {
              ...makeState(),
              Status: 'exited',
              Running: false,
              ExitCode: 1,
              FinishedAt: '2026-12-26T11:58:00.000Z',
              Health: undefined,
            },
            Config: fromPartial<Dockerode.ContainerInspectInfo['Config']>({ Tty: false, Labels: { 'com.docker.compose.service': 'postgres' } }),
          }),
        },
        containerLogs: {
          'im-app': 'Error: connect ECONNREFUSED 172.18.0.5:5432 - could not connect to postgres\n',
          'im-db': 'FATAL: data directory has wrong ownership\n',
        },
      },
    );

    expect(result.causes).toMatchObject([
      {
        code: 'database_unreachable',
        next: 'control_app',
        evidence: expect.arrayContaining([expect.stringContaining('ECONNREFUSED')]),
      },
    ]);
  });

  it('diagnoses wrong_architecture from exec format error', async () => {
    const result = await runDiagnosis(
      { app: 'legacy:runtipi' },
      {
        info: { urn: 'legacy:runtipi', name: 'Legacy' },
        containers: [makeReading({ id: 'leg-1', name: 'legacy', appUrn: 'legacy:runtipi', service: 'app', state: 'exited' })],
        inspections: {
          'leg-1': makeInspect({
            RestartCount: 4,
            State: {
              ...makeState(),
              Status: 'exited',
              Running: false,
              ExitCode: 126,
              FinishedAt: '2026-12-26T11:50:00.000Z',
              Health: undefined,
            },
          }),
        },
        containerLogs: {
          'leg-1': 'exec /usr/local/bin/app: exec format error\n',
        },
      },
    );

    expect(result.causes).toMatchObject([{ code: 'wrong_architecture', next: 'get_app' }]);
    expect((result.containers as Record<string, unknown>[])[0]).toMatchObject({
      exitCode: 126,
      exitMeaning: 'command not executable',
    });
  });

  it('diagnoses image_not_found from failed pull task even when app is not yet installed', async () => {
    const result = await runDiagnosis(
      { app: 'broken:runtipi' },
      {
        app: null,
        info: { urn: 'broken:runtipi', name: 'Broken' },
        tasks: [
          {
            id: 't-pull',
            appUrn: 'broken:runtipi',
            action: 'install',
            status: 'failed',
            phase: 'pulling_images',
            finishedAt: '2026-12-26T11:59:00.000Z',
            error: 'Error response from daemon: manifest for ghcr.io/example/broken:v9.9.9 not found: manifest unknown',
          },
        ],
      },
    );

    expect(result).toMatchObject({
      installed: false,
      healthy: false,
      causes: [{ code: 'image_not_found', next: 'get_app' }],
      next: 'get_app',
    });
  });

  it('diagnoses out_of_memory for exit code 137 with OOMKilled and distinguishes non-OOM 137', async () => {
    const oom = await runDiagnosis(
      { app: 'paperless:runtipi' },
      {
        containers: [
          makeReading({
            id: 'pl-1',
            name: 'paperless',
            appUrn: 'paperless:runtipi',
            service: 'webserver',
            state: 'exited',
            memoryBytes: null,
            memoryLimitBytes: null,
          }),
        ],
        inspections: {
          'pl-1': makeInspect({
            RestartCount: 3,
            State: {
              ...makeState(),
              Status: 'exited',
              Running: false,
              OOMKilled: true,
              ExitCode: 137,
              FinishedAt: '2026-12-26T11:59:00.000Z',
              Health: undefined,
            },
            HostConfig: { Memory: 256 * 1024 * 1024 } as Dockerode.ContainerInspectInfo['HostConfig'],
          }),
        },
        containerLogs: { 'pl-1': 'Processing document...\n' },
      },
    );

    expect(oom.containers).toMatchObject([
      {
        exitCode: 137,
        exitMeaning: 'out of memory',
        oomKilled: true,
        memory: { usedBytes: null, limitBytes: 256 * 1024 * 1024 },
      },
    ]);
    expect(oom.causes).toMatchObject([{ code: 'out_of_memory', next: 'set_app_overrides' }]);

    const sigkill = await runDiagnosis(
      { app: 'worker:runtipi' },
      {
        containers: [makeReading({ id: 'w-1', name: 'worker', appUrn: 'worker:runtipi', service: 'worker', state: 'exited' })],
        inspections: {
          'w-1': makeInspect({
            RestartCount: 0,
            State: {
              ...makeState(),
              Status: 'exited',
              Running: false,
              OOMKilled: false,
              ExitCode: 137,
              FinishedAt: '2026-12-26T11:59:00.000Z',
              Health: undefined,
            },
          }),
        },
        containerLogs: { 'w-1': 'Shutting down\n' },
      },
    );

    expect(sigkill.containers).toMatchObject([{ exitCode: 137, exitMeaning: 'killed (SIGKILL)', oomKilled: false }]);
    expect(sigkill.causes).toEqual([]);
  });

  it('diagnoses healthcheck_wrong when container runs normally but healthcheck probes the wrong port', async () => {
    const result = await runDiagnosis(
      { app: 'gitea:runtipi' },
      {
        containers: [
          makeReading({
            id: 'gt-1',
            name: 'gitea',
            appUrn: 'gitea:runtipi',
            service: 'gitea',
            state: 'running',
            health: 'unhealthy',
            readiness: {
              failingStreak: 8,
              lastCheckExitCode: 7,
              lastCheckAt: '2026-12-26T11:59:50.000Z',
              intervalSeconds: 30,
              startPeriodSeconds: 10,
              oomKilled: false,
              restartCount: 0,
              lastCheckIssue: 'connection',
              healthcheckPort: 8080,
              configuredPort: 3000,
            },
          }),
        ],
        inspections: {
          'gt-1': makeInspect({
            RestartCount: 0,
            State: {
              ...makeState(),
              Status: 'running',
              Running: true,
              Health: {
                Status: 'unhealthy',
                FailingStreak: 8,
                Log: [
                  {
                    Start: '2026-12-26T11:59:49Z',
                    End: '2026-12-26T11:59:50Z',
                    ExitCode: 7,
                    Output: 'curl: (7) Failed to connect to localhost port 8080: Connection refused\n',
                  },
                ],
              },
            },
            Config: {
              Tty: false,
              Labels: { 'com.docker.compose.service': 'gitea' },
              Env: ['PORT=3000'],
              Healthcheck: { Test: ['CMD-SHELL', 'curl -f http://localhost:8080/health'] },
            } as unknown as Dockerode.ContainerInspectInfo['Config'],
          }),
        },
        containerLogs: { 'gt-1': '2026-12-26T10:00:02Z Server listening on http://0.0.0.0:3000\n' },
      },
    );

    expect(result.healthy).toBe(false);
    expect(result.containers).toMatchObject([
      {
        state: 'running',
        health: {
          status: 'unhealthy',
          failingStreak: 8,
          lastCheckExitCode: 7,
          lastOutput: expect.stringContaining('Failed to connect to localhost port 8080'),
          healthcheckPort: 8080,
          configuredPort: 3000,
        },
      },
    ]);
    expect(result.causes).toMatchObject([{ code: 'healthcheck_wrong', next: 'set_app_overrides' }]);
  });

  it('handles multi-container apps with one failing container and tolerates one unreadable container', async () => {
    const result = await runDiagnosis(
      { app: 'stack:runtipi' },
      {
        info: { urn: 'stack:runtipi', name: 'Stack' },
        containers: [
          makeReading({ id: 's-web', name: 'stack-web', appUrn: 'stack:runtipi', service: 'web', state: 'running', health: 'healthy' }),
          makeReading({ id: 's-worker', name: 'stack-worker', appUrn: 'stack:runtipi', service: 'worker', state: 'restarting', health: 'unhealthy' }),
          makeReading({ id: 's-broken', name: 'stack-cache', appUrn: 'stack:runtipi', service: 'cache', state: 'running', health: 'unknown' }),
        ],
        inspections: {
          's-web': makeInspect({
            Config: fromPartial<Dockerode.ContainerInspectInfo['Config']>({ Tty: false, Labels: { 'com.docker.compose.service': 'web' } }),
          }),
          's-worker': makeInspect({
            RestartCount: 9,
            State: { ...makeState(), Status: 'restarting', Running: true, Restarting: true, ExitCode: 139, Health: undefined },
            Config: fromPartial<Dockerode.ContainerInspectInfo['Config']>({ Tty: false, Labels: { 'com.docker.compose.service': 'worker' } }),
          }),
          's-broken': new Error('permission denied on inspect'),
        },
        containerLogs: {
          's-worker': [
            '2026-12-26T11:58:01Z ERROR Segmentation fault in native addon',
            '2026-12-26T11:58:10Z ERROR Segmentation fault in native addon',
            '2026-12-26T11:58:20Z ERROR Segmentation fault in native addon',
          ].join('\n'),
        },
      },
    );

    const containers = result.containers as Record<string, unknown>[];
    expect(containers).toHaveLength(3);
    expect(containers.find((c) => c.id === 's-web')).toMatchObject({ state: 'running', health: { status: 'healthy' } });
    expect(containers.find((c) => c.id === 's-web')?.errorLines).toBeUndefined();
    expect(containers.find((c) => c.id === 's-worker')).toMatchObject({
      state: 'restarting',
      exitCode: 139,
      exitMeaning: 'crash (SIGSEGV)',
      restartCount: 9,
      errorLines: [{ line: 'ERROR Segmentation fault in native addon', count: 3 }],
    });
    expect(containers.find((c) => c.id === 's-broken')).toMatchObject({
      state: 'running',
      since: 'unknown',
      unreadable: true,
    });
    expect(result.causes).toMatchObject([{ code: 'container_crash', next: 'control_app' }]);
  });

  it('hides secrets in log lines, healthcheck outputs and task errors', async () => {
    const rawLogs = [
      'ERROR Cookie: orbis=PrivateCookie',
      'ERROR unexpected parameter SecretFromConfig',
      'ERROR unexpected argument FromContainerEnv',
      '2026-12-26T11:59:00Z ERROR failed to connect postgres://admin:SecretPass99@db:5432/app',
      '2026-12-26T11:59:01Z ERROR Authorization: Bearer sk-live-supersecret987654321',
      '2026-12-26T11:59:02Z ERROR DB_PASSWORD=AnotherSecretValue42',
      '2026-12-26T11:59:03Z ERROR GET https://cloud.test/s/Ab3x99?api_key=QuerySecret77 500',
      '2026-12-26T11:59:04Z ERROR JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SecretSig123',
      '2026-12-26T11:59:05Z FATAL: Missing required environment variable WEBHOOK_SECRET',
    ].join('\n');

    const result = await runDiagnosis(
      { app: 'vault:runtipi' },
      {
        app: { status: 'running', config: { APP_KEY: 'SecretFromConfig' } },
        containers: [makeReading({ id: 'v-1', name: 'vault', appUrn: 'vault:runtipi', service: 'vault', state: 'restarting', health: 'unhealthy' })],
        inspections: {
          'v-1': makeInspect({
            Config: fromPartial<Dockerode.ContainerInspectInfo['Config']>({ Env: ['POSTGRES_PASSWORD=FromContainerEnv'] }),
            RestartCount: 2,
            State: {
              ...makeState(),
              Status: 'restarting',
              Running: true,
              Restarting: true,
              ExitCode: 1,
              Health: {
                Status: 'unhealthy',
                FailingStreak: 3,
                Log: [
                  {
                    Start: '2026-12-26T11:59:00Z',
                    End: '2026-12-26T11:59:01Z',
                    ExitCode: 1,
                    Output: 'curl failed for https://me:HealthSecret11@localhost:8080/health?token=Tok999',
                  },
                ],
              },
            },
          }),
        },
        containerLogs: { 'v-1': rawLogs },
        tasks: [
          {
            id: 't-sec',
            appUrn: 'vault:runtipi',
            action: 'start',
            status: 'failed',
            finishedAt: '2026-12-26T11:59:10Z',
            error: 'Failed calling https://user:TaskSecret88@api.test/hooks/3f2b8c1e-0a1b-4c2d-8e3f-1234567890ab',
          },
        ],
      },
    );

    const serialized = JSON.stringify(result);
    for (const secret of [
      'SecretFromConfig',
      'FromContainerEnv',
      'PrivateCookie',
      'SecretPass99',
      'sk-live-supersecret987654321',
      'AnotherSecretValue42',
      'Ab3x99',
      'QuerySecret77',
      'SecretSig123',
      'HealthSecret11',
      'Tok999',
      'TaskSecret88',
      '3f2b8c1e-0a1b-4c2d-8e3f-1234567890ab',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('[hidden]');
    expect(serialized).toContain('WEBHOOK_SECRET');
  });

  it('lists all unhealthy and stopped apps briefly when app is omitted', async () => {
    const result = await runDiagnosis(
      {},
      {
        installed: [
          {
            app: { id: 1, status: 'running', pendingRestart: false },
            info: { urn: 'healthy:runtipi', name: 'Healthy' },
            metadata: {},
          },
          {
            app: { id: 2, status: 'stopped', pendingRestart: false },
            info: { urn: 'stopped:runtipi', name: 'Stopped App' },
            metadata: {},
          },
          {
            app: { id: 3, status: 'running', pendingRestart: false },
            info: { urn: 'oom:runtipi', name: 'OOM App' },
            metadata: {},
          },
        ],
        containers: [
          makeReading({ id: 'h-1', name: 'healthy', appUrn: 'healthy:runtipi', state: 'running', health: 'healthy' }),
          makeReading({
            id: 'o-1',
            name: 'oom-web',
            appUrn: 'oom:runtipi',
            service: 'web',
            state: 'exited',
            health: 'not-configured',
            readiness: {
              failingStreak: 0,
              lastCheckExitCode: null,
              lastCheckAt: null,
              intervalSeconds: null,
              startPeriodSeconds: null,
              oomKilled: true,
              restartCount: 4,
            },
          }),
        ],
        inspections: {
          'o-1': makeInspect({
            RestartCount: 4,
            State: {
              ...makeState(),
              Status: 'exited',
              Running: false,
              OOMKilled: true,
              ExitCode: 137,
              FinishedAt: '2026-12-26T11:55:00.000Z',
              Health: undefined,
            },
          }),
        },
        tasks: [
          {
            id: 't-stop-fail',
            appUrn: 'stopped:runtipi',
            action: 'start',
            status: 'failed',
            finishedAt: '2026-12-26T11:50:00.000Z',
            error: 'Port 8123 is already in use.',
          },
        ],
      },
    );

    expect(result).toMatchObject({
      healthy: false,
      installedCount: 3,
      unhealthyCount: 2,
    });
    const unhealthy = result.unhealthy as Record<string, unknown>[];
    expect(unhealthy.map((u) => u.app)).toEqual(['stopped:runtipi', 'oom:runtipi']);
    expect(unhealthy[0]).toMatchObject({
      app: 'stopped:runtipi',
      status: 'stopped',
      causes: [{ code: 'port_in_use', next: 'change_app_settings' }],
      next: 'change_app_settings',
    });
    expect(unhealthy[1]).toMatchObject({
      app: 'oom:runtipi',
      causes: [{ code: 'out_of_memory', next: 'set_app_overrides' }],
      containers: [{ name: 'oom-web', exitCode: 137, exitMeaning: 'out of memory', oomKilled: true }],
    });

    const allHealthy = await runDiagnosis(
      {},
      {
        installed: [{ app: { id: 1, status: 'running', pendingRestart: false }, info: { urn: 'ok:runtipi', name: 'OK' }, metadata: {} }],
        containers: [makeReading({ id: 'ok-1', name: 'ok', appUrn: 'ok:runtipi', state: 'running', health: 'healthy' })],
      },
    );
    expect(allHealthy).toEqual({
      stopped: [],
      stoppedCount: 0,
      healthy: true,
      summary: 'All installed apps are healthy.',
      installedCount: 1,
      unhealthyCount: 0,
      unhealthy: [],
    });
  });

  it('uses telemetry without showing uninspected Compose logs', async () => {
    const result = await runDiagnosis(
      { app: 'fallback:runtipi' },
      {
        containers: [makeReading({ id: 'fb-1', name: 'fallback-web', appUrn: 'fallback:runtipi', service: 'web', state: 'restarting' })],
        composeLog: [
          'web-1  | 2026-12-26T11:59:00Z Error: EACCES: permission denied, open "/data/db.sqlite"',
          'web-1  | 2026-12-26T11:59:01Z Error: EACCES: permission denied, open "/data/db.sqlite"',
        ].join('\n'),
      },
      { withoutDocker: true },
    );

    expect(result.containers).toMatchObject([
      {
        name: 'fallback-web',
        state: 'restarting',
        since: 'unknown',
        exitCode: null,
        unreadable: true,
      },
    ]);
    expect(result.causes).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('db.sqlite');
  });

  it('explains exit codes accurately without inventing unknown meanings', () => {
    expect(exitCodeMeaning(137, true)).toBe('out of memory');
    expect(exitCodeMeaning(137, false)).toBe('killed (SIGKILL)');
    expect(exitCodeMeaning(137, null)).toBe('killed (SIGKILL; out of memory unknown)');
    expect(exitCodeMeaning(139, false)).toBe('crash (SIGSEGV)');
    expect(exitCodeMeaning(126, false)).toBe('command not executable');
    expect(exitCodeMeaning(127, false)).toBe('command not found');
    expect(exitCodeMeaning(143, false)).toBe('stopped (SIGTERM)');
    expect(exitCodeMeaning(42, false)).toBe('unknown');
    expect(exitCodeMeaning(null, null)).toBeNull();
  });

  it('deduplicates repeated error lines and bounds the count', () => {
    const log = Array.from({ length: 15 }, (_, i) => `2026-12-26T12:00:${String(i).padStart(2, '0')}Z ERROR failure ${i % 3}`).join('\n');
    expect(extractErrorLines(log)).toEqual([
      { line: 'ERROR failure 0', count: 5 },
      { line: 'ERROR failure 1', count: 5 },
      { line: 'ERROR failure 2', count: 5 },
    ]);
  });

  it('registers diagnose_app as a read-only view tool in McpService for MCP clients and the assistant', async () => {
    const mcp = new McpService(
      fromPartial<DockerService>({}),
      fromPartial<I18nService>({ getTranslation: async () => ({}) }),
      fromPartial<LoggerService>({}),
    );
    const external = (await mcp.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { name: 'Client', rights: [], userId: 1, access: 'view', port: 3000 },
    )) as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } };
    expect(external.result.tools).toContainEqual(
      expect.objectContaining({ name: 'diagnose_app', annotations: expect.objectContaining({ readOnlyHint: true }) }),
    );

    const assistant = (await mcp.handle(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        name: 'Assistant',
        rights: [],
        userId: 1,
        access: 'view',
        port: 3000,
        person: { suggest: vi.fn(), used: vi.fn() },
      },
    )) as { result: { tools: { name: string }[] } };
    expect(assistant.result.tools.map((tool) => tool.name)).toContain('diagnose_app');

    const badInput = (await mcp.handle(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'diagnose_app', arguments: { app: '../etc/passwd' } } },
      { name: 'Client', rights: [], userId: 1, access: 'view', port: 3000 },
    )) as { result: { isError?: boolean } };
    expect(badInput.result.isError).toBe(true);
  });
});

it.each(['Bind for 127.0.0.1:1234 failed: permission denied', 'database is missing', 'file is required'])(
  'does not guess a port conflict or missing variable from %s',
  async (error) => {
    const result = await runDiagnosis(
      { app: 'demo:runtipi' },
      {
        app: { status: 'stopped' },
        tasks: [{ appUrn: 'demo:runtipi', id: 'bad', action: 'start', status: 'failed', finishedAt: '2026-12-26T12:00:00Z', error }],
      },
    );
    expect(result.lastFailedTask).toMatchObject({ reason: error });
    expect(JSON.stringify(result.causes)).not.toMatch(/port_in_use|missing_variable/);
  },
);
it('restricts evidence to this container run and the latest lifecycle failure', async () => {
  const fixture: Fixture = {
    containers: [makeReading({ state: 'restarting' })],
    inspections: { 'c-web': makeInspect({ State: makeState({ Status: 'restarting', Health: undefined, StartedAt: '2026-12-26T10:00:00.731Z' }) }) },
    tasks: ['backup', 'start'].map((action, index) => ({
      appUrn: 'demo:runtipi',
      id: action,
      action,
      status: 'failed',
      finishedAt: index ? '2026-12-25T10:00:00Z' : '2026-12-26T12:00:00Z',
      error: 'Port 443 is already in use',
    })),
  };
  const result = await runDiagnosis({ app: 'demo:runtipi' }, fixture);
  expect(result.causes).toEqual([]);
  expect(fixture.since).toBe(Date.parse('2026-12-26T10:00:00.731Z') / 1000);
});
it('does not call undetermined container health healthy or read uninspected logs', async () => {
  const fixture: Fixture = {
    installed: [{ app: { status: 'running' }, info: { urn: 'demo:runtipi' }, metadata: {} }],
    containers: [makeReading({ health: 'unknown' })],
    containerLogs: { 'c-web': 'ERROR private-override-value' },
  };
  expect(await runDiagnosis({}, fixture)).toMatchObject({
    partial: true,
    healthy: null,
    unhealthyCount: 0,
    unknownCount: 1,
    unknown: [{ app: 'demo:runtipi' }],
  });
  expect(await runDiagnosis({}, { ...fixture, containers: [makeReading({})], omitted: 2 })).toMatchObject({
    healthy: null,
    installedCount: 3,
    partial: true,
    omitted: 2,
    unhealthyCount: 0,
  });
  fixture.containers = [makeReading({ state: 'restarting' })];
  const result = await runDiagnosis({ app: 'demo:runtipi' }, fixture);
  expect(JSON.stringify(result)).not.toContain('private-override-value');
  expect(fixture.since).toBeUndefined();
});

it('uses the server port decision and names a unique current holder when Docker omitted it', async () => {
  const port = await import('../../docker/published-ports');
  const live = vi
    .spyOn(port, 'listeners')
    .mockResolvedValue({ addresses: [], listeners: [{ port: 53, address: '192.0.2.8', protocol: 'udp', program: 'dnsmasq' }] });
  const stopped = async (error: string) =>
    runDiagnosis(
      { app: 'demo:runtipi' },
      {
        app: { status: 'stopped' },
        tasks: [{ appUrn: 'demo:runtipi', id: 'bad', action: 'start', status: 'failed', finishedAt: '2026-12-26T12:00:00Z', error }],
      },
    );
  try {
    expect((await stopped('Port 53 is used by named. DNS requests need port 53.')).causes).toMatchObject([
      { code: 'port_in_use', evidence: [expect.stringContaining('named')] },
    ]);
    expect(live).not.toHaveBeenCalled();
    for (const error of [
      'Port 53 is already in use.',
      'listen tcp 192.0.2.8:53: bind: address already in use',
      'listen udp 192.0.2.9:53: bind: address already in use',
    ]) {
      const result = await stopped(error);
      expect(result.causes).toMatchObject([{ code: 'port_in_use', evidence: expect.arrayContaining([expect.stringContaining('unknown')]) }]);
      expect(JSON.stringify(result)).not.toContain('dnsmasq');
    }
    expect((await stopped('listen udp 0.0.0.0:53: bind: address already in use')).causes).toMatchObject([
      { code: 'port_in_use', evidence: expect.arrayContaining(['Port 53 is used by dnsmasq.']) },
    ]);
  } finally {
    live.mockRestore();
  }
});
it('reports an automatic port change with the running address', async () => {
  const result = await runDiagnosis(
    { app: 'demo:runtipi' },
    {
      tasks: [
        {
          appUrn: 'demo:runtipi',
          id: 'ok',
          action: 'install',
          status: 'succeeded',
          portChanges: [{ from: 8079, to: 8080 }],
          finishedAt: '2026-12-26T12:00:00Z',
        },
      ],
      containers: [makeReading({})],
      inspections: { 'c-web': makeInspect() },
    },
  );
  expect(result).toMatchObject({
    healthy: true,
    addresses: expect.arrayContaining([expect.objectContaining({ url: 'http://10.1.2.3:8080/' })]),
    portChanges: ['At installation, port 8079 was in use, so Demo was assigned port 8080.'],
  });
});

it('checks the current owner of a conflicting name before recommending cleanup or a retry', async () => {
  const name = 'demo_runtipi-demo-1';
  const task = {
    id: 'task',
    action: 'install',
    status: 'failed',
    appUrn: 'demo:runtipi',
    finishedAt: 'now',
    error: 'The container name "/' + name + '" is already in use by container "abc".',
  };
  const container = { Id: 'a'.repeat(64), Names: ['/' + name], State: 'created', SizeRw: 0, Labels: { 'com.docker.compose.project': 'foreign' } };
  const listContainers = vi.fn().mockResolvedValue([]);
  const run = async () =>
    agentTools.get_task?.run(
      { task: 'task' },
      fromPartial({ api: { get: vi.fn().mockResolvedValue({ tasks: [task] }) }, docker: { listContainers } }),
    );
  expect(await run()).toMatchObject({ conflict: { name, occupied: false, next: 'install_app' } });
  listContainers.mockResolvedValue([container]);
  expect(await run()).toMatchObject({ conflict: { name, owner: 'Compose project foreign', occupied: true, removable: false } });
  const Labels = {
    'com.docker.compose.project': 'demo_runtipi',
    'runtipi.appurn': 'demo:runtipi',
    'runtipi.managed': 'true',
    'io.orbis.app-update.stage': '35771799-ca86-4967-b558-eec9aaa7a89d',
  };
  listContainers.mockResolvedValue([{ ...container, Labels }]);
  expect(await run()).toMatchObject({ conflict: { name, removable: true, next: 'install_app' } });
  listContainers.mockResolvedValue([{ ...container, Labels, State: 'running' }]);
  expect(await run()).toMatchObject({ conflict: { name, removable: false } });
  listContainers.mockRejectedValue(Error('offline'));
  expect(await run()).toMatchObject({ conflict: { name, occupied: null } });
});
