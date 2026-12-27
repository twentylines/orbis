import { describe, expect, it, vi, afterEach } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type Dockerode from 'dockerode';
import type { AppsRepository } from '@/modules/apps/apps.repository';
import { ContainerTelemetryService, containerReadiness, containerUsage } from '../container-telemetry.service';

const statistics = (memory = { usage: 1000, limit: 4000, stats: { inactive_file: 200 } }) =>
  ({
    cpu_stats: { cpu_usage: { total_usage: 150, percpu_usage: [1, 1] }, system_cpu_usage: 2000, online_cpus: 2 },
    precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
    memory_stats: memory,
    networks: { eth0: { rx_bytes: 400, tx_bytes: 700 } },
    blkio_stats: {
      io_service_bytes_recursive: [
        { op: 'Read', value: 12 },
        { op: 'Write', value: 34 },
      ],
    },
  }) as unknown as Dockerode.ContainerStats;

afterEach(() => vi.useRealTimers());

describe('Docker telemetry', () => {
  it('labels Orbis services without changing their Docker identities or relabelling apps', async () => {
    const docker = mock<Dockerode>();
    const apps = mock<AppsRepository>();
    apps.getApps.mockResolvedValue([]);
    const container = (name: string, service = name, appUrn?: string) => ({
      Id: `id-${name}`,
      Names: [`/${name}`],
      State: 'running',
      Labels: { 'com.docker.compose.service': service, 'runtipi.appurn': appUrn },
    });
    docker.listContainers.mockResolvedValue([
      container('runtipi'),
      container('runtipi-db'),
      container('runtipi-queue'),
      container('runtipi-reverse-proxy'),
      container('runtipi-db-copy', 'runtipi-db'),
      container('runtipi-other'),
    ] as never);
    docker.getContainer.mockReturnValue({ inspect: vi.fn().mockResolvedValue({ State: { Status: 'running' } }) } as never);
    const { containers } = await new ContainerTelemetryService(docker, apps).read('health');
    expect(containers.map(({ name, displayName }) => [name, displayName])).toEqual([
      ['runtipi', 'Orbis'],
      ['runtipi-db', 'Orbis Database'],
      ['runtipi-db-copy', undefined],
      ['runtipi-other', undefined],
      ['runtipi-queue', 'Orbis Queue'],
      ['runtipi-reverse-proxy', 'Orbis Reverse Proxy'],
    ]);
    expect(containers[1]).toMatchObject({ id: 'id-runtipi-db', service: 'runtipi-db' });
    docker.listContainers.mockResolvedValue([container('runtipi', 'runtipi', 'demo:official'), container('runtipi-db', 'custom')] as never);
    const other = await new ContainerTelemetryService(docker, apps).read('health');
    expect(other.containers.map((item) => item.displayName)).toEqual([undefined, undefined]);
  });

  it('marks helpers of an app that did their work', async () => {
    const docker = mock<Dockerode>();
    const apps = mock<AppsRepository>();
    apps.getApps.mockResolvedValue([]);
    const container = (name: string, exit?: number) => {
      const Labels = {
        'com.docker.compose.service': name,
        'com.docker.compose.project': 'demo_store',
        'io.orbis.umbrel': 'true',
        'com.docker.compose.depends_on':
          name === 'web' ? 'failed:service_completed_successfully:false,setup:service_completed_successfully:false' : '',
        'runtipi.appurn': 'demo:store',
      };
      const State = exit === undefined ? { Status: 'running', Running: true } : { Status: 'exited', ExitCode: exit };
      return { Id: name, Names: [`/${name}`], State: State.Status, Labels, inspected: { State, Config: { Labels }, HostConfig: {} } };
    };
    const all = [container('failed', 1), container('setup', 0), container('worker', 0), container('web')];
    docker.listContainers.mockResolvedValue(all as never);
    docker.getContainer.mockImplementation((id) => ({ inspect: async () => all.find(({ Id }) => Id === id)?.inspected }) as never);
    const { containers } = await new ContainerTelemetryService(docker, apps).read('health');
    expect(containers.map(({ name, finished }) => [name, finished])).toEqual([
      ['failed', undefined],
      ['setup', true],
      ['web', undefined],
      ['worker', undefined],
    ]);
  });

  it('classifies finished helpers across inspection order, restart policies, OOM exits, unmanaged containers, and pre-label Umbrel apps', async () => {
    const docker = mock<Dockerode>();
    const apps = mock<AppsRepository>();
    apps.getApps.mockResolvedValue([]);
    const legacyPrefix = 'umbrel_d42269c90e6f4616f4e6_';
    const exited = (id: string, labels: Record<string, string>, extra: { state?: Record<string, unknown>; policy?: string } = {}) => ({
      Id: id,
      Names: [`/${id}`],
      State: 'exited',
      Labels: labels,
      inspected: {
        State: { Status: 'exited', Running: false, Restarting: false, Dead: false, OOMKilled: false, ExitCode: 0, ...extra.state },
        Config: { Labels: labels, Env: ['SECRET=should-not-be-retained'] },
        HostConfig: extra.policy === undefined ? {} : { RestartPolicy: { Name: extra.policy } },
      },
    });
    const baseLabels = (service: string, extra: Record<string, string> = {}) => ({
      'com.docker.compose.service': service,
      'com.docker.compose.project': 'demo_store',
      'io.orbis.umbrel': 'true',
      'runtipi.appurn': 'demo:store',
      ...extra,
    });
    const webLabels = baseLabels('web', {
      'com.docker.compose.depends_on': [
        'after:service_completed_successfully:false',
        'always:service_completed_successfully:false',
        'before:service_completed_successfully:false',
        'oom:service_completed_successfully:false',
        'unmanaged:service_completed_successfully:false',
      ].join(','),
    });
    const legacyMigrationLabels = {
      'runtipi.managed': 'true',
      'runtipi.appurn': 'affine:hist',
      'com.docker.compose.project': 'affine_hist',
      'com.docker.compose.service': `${legacyPrefix}migration`,
    };
    const legacyWebLabels = {
      'runtipi.managed': 'true',
      'runtipi.appurn': 'affine:hist',
      'com.docker.compose.project': 'affine_hist',
      'com.docker.compose.service': `${legacyPrefix}web`,
      'com.docker.compose.depends_on': `${legacyPrefix}migration:service_completed_successfully:false`,
    };
    const unmanagedLabels = {
      'com.docker.compose.service': 'unmanaged',
      'com.docker.compose.project': 'demo_store',
      'io.orbis.umbrel': 'true',
    };
    const all = [
      exited('before', baseLabels('before'), { policy: 'on-failure' }),
      exited('always', baseLabels('always'), { policy: 'always' }),
      exited('oom', baseLabels('oom'), { state: { OOMKilled: true } }),
      exited('unmanaged', unmanagedLabels),
      exited('legacy-migration', legacyMigrationLabels),
      {
        Id: 'web',
        Names: ['/web'],
        State: 'running',
        Labels: webLabels,
        inspected: { State: { Status: 'running', Running: true }, Config: { Labels: webLabels }, HostConfig: {} },
      },
      {
        Id: 'legacy-web',
        Names: ['/legacy-web'],
        State: 'running',
        Labels: legacyWebLabels,
        inspected: { State: { Status: 'running', Running: true }, Config: { Labels: legacyWebLabels }, HostConfig: {} },
      },
      exited('after', baseLabels('after')),
    ];
    docker.listContainers.mockResolvedValue(all as never);
    docker.getContainer.mockImplementation((id) => ({ inspect: async () => all.find(({ Id }) => Id === id)?.inspected }) as never);
    const { containers } = await new ContainerTelemetryService(docker, apps).read('health');
    expect(containers.map(({ name, finished }) => [name, finished])).toEqual([
      ['after', true],
      ['always', undefined],
      ['before', true],
      ['legacy-migration', true],
      ['legacy-web', undefined],
      ['oom', undefined],
      ['unmanaged', undefined],
      ['web', undefined],
    ]);
  });

  it('uses Docker CPU deltas and excludes reclaimable file cache on both cgroup layouts', () => {
    expect(containerUsage(statistics())).toMatchObject({
      cpuPercent: 5,
      memoryBytes: 800,
      memoryLimitBytes: 4000,
      receivedBytes: 400,
      transmittedBytes: 700,
      blockReadBytes: 12,
      blockWriteBytes: 34,
    });
    expect(containerUsage(statistics({ usage: 1000, limit: 4000, stats: { total_inactive_file: 300 } } as never)).memoryBytes).toBe(700);
    const first = statistics();
    first.precpu_stats = {} as never;
    expect(containerUsage(first).cpuPercent).toBeNull();
    expect(
      containerUsage(first, { ...statistics(), cpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 1000 } } as never).cpuPercent,
    ).toBeNull();
  });

  it('reports a share of total host CPU and rejects invalid or topology-changing intervals', () => {
    const reading = statistics();
    reading.cpu_stats = { cpu_usage: { total_usage: 200 }, system_cpu_usage: 1800, online_cpus: 8 } as never;
    reading.precpu_stats = { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000, online_cpus: 8 } as never;
    expect(containerUsage(reading).cpuPercent).toBe(12.5);
    reading.cpu_stats.cpu_usage.total_usage = 900;
    expect(containerUsage(reading).cpuPercent).toBe(100);
    reading.cpu_stats.cpu_usage.total_usage = 901;
    expect(containerUsage(reading).cpuPercent).toBeNull();
    reading.cpu_stats.cpu_usage.total_usage = 200;
    reading.precpu_stats.online_cpus = 4;
    expect(containerUsage(reading).cpuPercent).toBeNull();
    reading.precpu_stats = { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 } as never;
    expect(containerUsage(reading).cpuPercent).toBe(12.5);
    reading.cpu_stats.system_cpu_usage = 1000;
    expect(containerUsage(reading).cpuPercent).toBeNull();
    reading.cpu_stats.system_cpu_usage = Number.NaN;
    expect(containerUsage(reading).cpuPercent).toBeNull();
  });

  it('shares samples, joins legacy Compose apps, and only returns selected safe fields', async () => {
    vi.useFakeTimers();
    const docker = mock<Dockerode>();
    const apps = mock<AppsRepository>();
    apps.getApps.mockResolvedValue([{ appName: 'demo', appStoreSlug: 'official' }] as never);
    docker.listContainers.mockResolvedValue([
      {
        Id: 'container-a',
        Names: ['/demo'],
        State: 'running',
        Labels: { 'com.docker.compose.project': 'demo_official', 'private.value': 'must-not-appear' },
        Command: 'must-not-appear',
      },
    ] as never);
    const checkedAt = new Date(Date.now() - 1000).toISOString();
    const inspect = vi.fn().mockResolvedValue({
      State: {
        Status: 'running',
        OOMKilled: false,
        Health: { Status: 'unhealthy', FailingStreak: 3, Log: [{ End: checkedAt, ExitCode: 1, Output: 'must-not-appear' }] },
      },
      RestartCount: 2,
      Config: { Env: ['must-not-appear'], Healthcheck: { Test: ['CMD-SHELL', 'must-not-appear'], Interval: 30e9, StartPeriod: 60e9 } },
    });
    const stats = vi.fn().mockResolvedValue(statistics());
    docker.getContainer.mockReturnValue({ inspect, stats } as never);
    const service = new ContainerTelemetryService(docker, apps);
    const [first, second] = await Promise.all([service.read(), service.read()]);
    expect(first).toBe(second);
    expect(docker.listContainers).toHaveBeenCalledOnce();
    expect(first.containers[0]).toMatchObject({
      appUrn: 'demo:official',
      health: 'unhealthy',
      cpuPercent: 5,
      memoryBytes: 800,
      readiness: {
        failingStreak: 3,
        lastCheckExitCode: 1,
        lastCheckAt: checkedAt,
        intervalSeconds: 30,
        startPeriodSeconds: 60,
        oomKilled: false,
        restartCount: 2,
      },
    });
    expect(JSON.stringify(first)).not.toContain('must-not-appear');
    expect(stats.mock.calls[0]?.[0]).toMatchObject({ stream: false, 'one-shot': true, abortSignal: expect.any(AbortSignal) });
    vi.advanceTimersByTime(5000);
    await service.read();
    expect(docker.listContainers).toHaveBeenCalledTimes(2);
  });

  it('keeps health and readiness current without reading container resource stats', async () => {
    const docker = mock<Dockerode>();
    const apps = mock<AppsRepository>();
    apps.getApps.mockResolvedValue([]);
    docker.listContainers.mockResolvedValue([{ Id: 'container-a', Names: ['/demo'], State: 'running', Labels: {} }] as never);
    const inspect = vi.fn().mockResolvedValue({ State: { Status: 'running', Health: { Status: 'healthy' } } });
    const stats = vi.fn().mockResolvedValue(statistics());
    docker.getContainer.mockReturnValue({ inspect, stats } as never);
    const service = new ContainerTelemetryService(docker, apps);
    const [a, b] = await Promise.all([service.read('health'), service.read('health')]);
    expect(a).toBe(b);
    expect(a.containers[0]).toMatchObject({ health: 'healthy', statsAvailable: false, cpuPercent: null });
    expect(inspect).toHaveBeenCalledOnce();
    expect(stats).not.toHaveBeenCalled();
    const metrics = await service.read();
    expect(metrics.containers[0]).toMatchObject({ health: 'healthy', statsAvailable: true, cpuPercent: 5 });
    expect(stats).toHaveBeenCalledOnce();
    expect(docker.listContainers).toHaveBeenCalledOnce();
    expect(apps.getApps).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledOnce();
  });

  it('shares inspection across concurrent views and publishes health while stats are still pending', async () => {
    const docker = mock<Dockerode>();
    const apps = mock<AppsRepository>();
    apps.getApps.mockResolvedValue([]);
    docker.listContainers.mockResolvedValue([{ Id: 'container-a', Names: ['/demo'], State: 'running', Labels: {} }] as never);
    const inspect = vi.fn().mockResolvedValue({ State: { Status: 'running', Health: { Status: 'healthy' } } });
    const usage = Promise.withResolvers<Dockerode.ContainerStats>();
    const stats = vi.fn().mockReturnValue(usage.promise);
    docker.getContainer.mockReturnValue({ inspect, stats } as never);
    const service = new ContainerTelemetryService(docker, apps);

    const metrics = service.read();
    try {
      const health = await service.read('health');
      expect(health.containers[0]).toMatchObject({ health: 'healthy', statsAvailable: false });
      expect(docker.listContainers).toHaveBeenCalledOnce();
      expect(apps.getApps).toHaveBeenCalledOnce();
      expect(inspect).toHaveBeenCalledOnce();
      expect(stats).toHaveBeenCalledOnce();
    } finally {
      usage.resolve(statistics());
    }
    expect((await metrics).containers[0]).toMatchObject({ health: 'healthy', statsAvailable: true, cpuPercent: 5 });
  });

  it('preserves zero readiness counts, converts nanoseconds, and only reports the latest check', () => {
    const result = containerReadiness({
      State: {
        OOMKilled: true,
        Health: { FailingStreak: 0, Log: [{ ExitCode: 1 }, { ExitCode: 0, End: '2026-01-01T00:00:00.123456789Z' }] },
      },
      RestartCount: 0,
      Config: { Healthcheck: { Interval: 500_000_000, StartPeriod: 0 } },
    } as never);
    expect(result).toEqual({
      failingStreak: 0,
      lastCheckExitCode: 0,
      lastCheckAt: '2026-01-01T00:00:00.123Z',
      intervalSeconds: 0.5,
      startPeriodSeconds: 0,
      oomKilled: true,
      restartCount: 0,
      lastCheckIssue: null,
      healthcheckPort: null,
      configuredPort: null,
    });
    expect(containerReadiness({ State: {}, Config: {} } as never)).toEqual({
      failingStreak: null,
      lastCheckExitCode: null,
      lastCheckAt: null,
      intervalSeconds: null,
      startPeriodSeconds: null,
      oomKilled: null,
      restartCount: null,
      lastCheckIssue: null,
      healthcheckPort: null,
      configuredPort: null,
    });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, -1, false, '4'])(
    'rejects invalid readiness counters and durations %j without leaking source values',
    (value) => {
      const result = containerReadiness({
        State: { OOMKilled: 'private', Health: { FailingStreak: value, Log: [{ ExitCode: 'private', End: '/private', Output: 'private' }] } },
        RestartCount: value,
        Config: { Env: ['private'], Healthcheck: { Test: ['private'], Interval: value, StartPeriod: value } },
      } as never);
      expect(Object.values(result)).toEqual(Array(10).fill(null));
      expect(JSON.stringify(result)).not.toContain('private');
    },
  );

  it('returns only a safe failure category and literal ports from a failed healthcheck', () => {
    const result = containerReadiness({
      State: {
        Health: { Status: 'unhealthy', Log: [{ ExitCode: 7, Output: 'curl: (7) Failed to connect to localhost port 5797. private-secret-value' }] },
      },
      Config: {
        Env: ['PRIVATE_KEY=private-secret-value', 'PORT=8015'],
        Healthcheck: { Test: ['CMD-SHELL', 'curl -f localhost:5797/health?token=private-secret-value'] },
      },
    } as never);
    expect(result).toMatchObject({ lastCheckIssue: 'connection', healthcheckPort: 5797, configuredPort: 8015 });
    expect(JSON.stringify(result)).not.toContain('private-secret-value');
    expect(JSON.stringify(result)).not.toContain('localhost');
    expect(JSON.stringify(result)).not.toContain('curl');
  });

  it.each([
    ['curl: (28) Operation timed out', 'timeout'],
    ['getaddrinfo EAI_AGAIN', 'dns'],
    ['Permission denied reading application state', 'permission'],
    ['HTTP/1.1 401 Unauthorized', 'http-auth'],
    ['curl: (22) The requested URL returned error: 503', 'http-error'],
    ['sh: healthcheck: command not found', 'command-missing'],
    ['An unrecognized diagnostic', null],
  ])('classifies the latest failed healthcheck without returning its output: %s', (Output, lastCheckIssue) => {
    expect(containerReadiness({ State: { Health: { Status: 'starting', Log: [{ ExitCode: 1, Output }] } }, Config: {} } as never)).toMatchObject({
      lastCheckIssue,
    });
  });

  it('ignores old failures, successful checks, ambiguous targets and substituted ports', () => {
    const result = containerReadiness({
      State: {
        Health: {
          Status: 'healthy',
          Log: [
            { ExitCode: 1, Output: 'Permission denied' },
            { ExitCode: 0, Output: 'Prior error: Connection refused' },
          ],
        },
      },
      Config: { Env: ['PORT=9000', 'PORT=${PRIVATE_PORT}'], Healthcheck: { Test: ['CMD-SHELL', 'curl localhost:9000 && curl 127.0.0.1:9001'] } },
    } as never);
    expect(result).toMatchObject({ lastCheckIssue: null, healthcheckPort: null, configuredPort: null });
  });

  it.each([
    ['curl http://localhost:8015/health', 8015],
    ['wget https://127.0.0.1:8443/status', 8443],
    ['curl http://[::1]:8015/health', 8015],
    ['curl localhost:8015 && curl localhost:8015', 8015],
    ['curl localhost:8015 && curl 127.0.0.1:8016', null],
    ['curl localhost:${PORT}/health', null],
    ['curl localhost:8015${SUFFIX}/health', null],
    ['curl remote.example:8015/health', null],
    ['curl localhost:65536/health', null],
  ])('only returns unambiguous literal loopback ports: %s', (command, port) => {
    const result = containerReadiness({
      State: { Health: { Status: 'unhealthy', Log: [{ ExitCode: 1, Output: 'Connection refused' }] } },
      Config: { Env: ['PORT=9000', 'PORT=${PRIVATE_PORT}'], Healthcheck: { Test: ['CMD-SHELL', command] } },
    } as never);
    expect(result.healthcheckPort).toBe(port);
    expect(result.configuredPort).toBeNull();
  });

  it('does not classify a successful latest check, unknown state or unbounded diagnostic text', () => {
    for (const [Status, ExitCode, Output] of [
      ['unhealthy', 0, 'Prior error: Connection refused'],
      ['unknown', 1, 'Connection refused'],
      ['starting', undefined, 'Connection refused'],
      ['unhealthy', 1, `${'x'.repeat(4096)} Connection refused`],
    ]) {
      expect(containerReadiness({ State: { Health: { Status, Log: [{ ExitCode, Output }] } }, Config: {} } as never).lastCheckIssue).toBeNull();
    }
  });

  it.each(['0001-01-01T00:00:00Z', 'not a timestamp', new Date(Date.now() + 60_000).toISOString()])(
    'does not publish an invalid or uninitialized latest check time %s',
    (End) => {
      const result = containerReadiness({ State: { Health: { Log: [{ ExitCode: -1, End }] } }, Config: { Healthcheck: { Interval: 0 } } } as never);
      expect(result.lastCheckAt).toBeNull();
      expect(result.lastCheckExitCode).toBe(-1);
      expect(result.intervalSeconds).toBeNull();
    },
  );

  it('keeps inspection failures unknown without inventing readiness metadata or dropping other containers', async () => {
    const docker = mock<Dockerode>();
    const apps = mock<AppsRepository>();
    apps.getApps.mockResolvedValue([]);
    docker.listContainers.mockResolvedValue(
      ['unreadable', 'running'].map((Id) => ({ Id, Names: [`/${Id}`], State: 'running', Labels: {} })) as never,
    );
    docker.getContainer.mockImplementation(
      (id) =>
        ({
          inspect:
            id === 'unreadable' ? vi.fn().mockRejectedValue(new Error('private')) : vi.fn().mockResolvedValue({ State: { Status: 'running' } }),
          stats: vi.fn().mockResolvedValue(statistics()),
        }) as never,
    );
    const result = await new ContainerTelemetryService(docker, apps).read();
    expect(result.available).toBe(true);
    expect(result.containers).toHaveLength(2);
    expect(result.containers.find((item) => item.id === 'unreadable')).toMatchObject({ health: 'unknown', readiness: null });
    expect(result.containers.find((item) => item.id === 'running')).toMatchObject({ health: 'not-configured' });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('does not report stopped containers as healthy or manufacture unavailable resource readings', async () => {
    const docker = mock<Dockerode>();
    const apps = mock<AppsRepository>();
    apps.getApps.mockResolvedValue([]);
    docker.listContainers.mockResolvedValue([{ Id: 'stopped', Names: ['/stopped'], State: 'exited', Labels: {} }] as never);
    const stats = vi.fn();
    docker.getContainer.mockReturnValue({ inspect: vi.fn().mockResolvedValue({ State: { Status: 'exited' } }), stats } as never);
    const result = await new ContainerTelemetryService(docker, apps).read();
    expect(stats).not.toHaveBeenCalled();
    expect(result.containers[0]).toMatchObject({
      state: 'exited',
      health: 'not-configured',
      cpuPercent: null,
      memoryBytes: null,
      statsAvailable: false,
    });
    docker.listContainers.mockRejectedValue(new Error('daemon disconnected'));
    expect(await new ContainerTelemetryService(docker, apps).read()).toMatchObject({ available: false, containers: [] });
  });
});
