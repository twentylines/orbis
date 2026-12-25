/// <reference types="bun" />
import { expect, test } from 'bun:test';
import type { ContainerReading, ContainerTelemetry } from '@runtipi/common/schemas';
import {
  containerHealthView,
  appDockerHealth,
  appHealthSnapshot,
  sameAppHealth,
  containerHealthReason,
  displayedAppStatus,
} from './container-health';
const container = (health: ContainerReading['health'], state = 'running') => ({ health, state }) as ContainerReading;
test('shares per-app health work across tiles without retaining old CPU samples or masking health changes', () => {
  const sample = {
    available: true,
    containers: [
      { ...container('healthy'), appUrn: 'one:store' },
      { ...container('unhealthy'), appUrn: 'two:store' },
    ],
  } as ContainerTelemetry;
  const first = appHealthSnapshot(sample, 'one:store');
  expect(appHealthSnapshot(sample, 'one:store')).toBe(first);
  const cpuOnly = { ...sample, sampledAt: 'later' };
  expect(sameAppHealth(first, appHealthSnapshot(cpuOnly, 'one:store'))).toBe(true);
  expect(appHealthSnapshot(sample, 'two:store').state).toBe('unhealthy');
  const failed = { ...sample, containers: [{ ...sample.containers[0], health: 'unhealthy' }] } as ContainerTelemetry;
  expect(sameAppHealth(first, appHealthSnapshot(failed, 'one:store'))).toBe(false);
  expect(appHealthSnapshot(sample, 'one:store', true).label).toBe('Docker unavailable');
});

test('exited containers cannot inherit stale starting or unhealthy check states', () => {
  for (const health of ['healthy', 'starting', 'unhealthy', 'unknown', 'not-configured'] as const) {
    expect(appDockerHealth([container(health, 'exited')]).state).toBe('stopped');
    expect(appDockerHealth([container('healthy'), container(health, 'exited')]).state).toBe('partial');
  }
  expect(appDockerHealth([container('starting')]).label).toBe('Readiness pending');
  expect(appDockerHealth([container('starting', 'restarting')]).label).toBe('Restarting');
});

test('a helper that did its work does not make its app look stopped', () => {
  const helper = { ...container('not-configured', 'exited'), finished: true } as ContainerReading;
  expect(appDockerHealth([container('healthy'), helper])).toEqual(appDockerHealth([container('healthy')]));
  expect(appDockerHealth([container('healthy'), helper, container('unknown', 'exited')]).state).toBe('partial');
  expect(appDockerHealth([helper]).state).toBe('stopped');
});

test('live process state overrides an obsolete running app record without confusing readiness with lifecycle', () => {
  expect(displayedAppStatus('running', appDockerHealth([container('not-configured', 'restarting')]))).toBe('restarting');
  expect(displayedAppStatus('running', appDockerHealth([container('unhealthy', 'exited')]))).toBe('stopped');
  expect(displayedAppStatus('running', appDockerHealth([container('starting')]))).toBe('running');
  expect(displayedAppStatus('installing', appDockerHealth([container('healthy')]))).toBe('installing');
});

test('health explanations use safe structured evidence and distinguish readiness from process state', () => {
  const item = { ...container('unhealthy'), readiness: { failingStreak: 3, lastCheckExitCode: 1, intervalSeconds: 30 } } as ContainerReading;
  expect(containerHealthReason(item)).toContain('3 consecutive failed checks');
  expect(containerHealthReason(item)).toContain('last exit code 1');
  expect(containerHealthReason(container('starting'))).toContain('process is running');
  expect(containerHealthReason(container('unhealthy', 'exited'))).toBe('Container state: exited.');
});
test('counts configured checks without treating unchecked auxiliary containers as failed coverage', () => {
  const result = appDockerHealth([container('healthy'), ...Array.from({ length: 4 }, () => container('not-configured'))]);
  expect(result).toEqual({ state: 'healthy', label: 'Healthy', checked: 1, total: 5 });
});

test('explains classified connection failures and literal port settings without claiming a repair', () => {
  const item = {
    ...container('unhealthy'),
    readiness: { lastCheckIssue: 'connection', healthcheckPort: 5797, configuredPort: 8015 },
  } as ContainerReading;
  const reason = containerHealthReason(item);
  expect(reason).toContain('could not connect');
  expect(reason).toContain("targets port 5797; the app's PORT setting is 8015");
  for (const readiness of [
    { ...item.readiness, configuredPort: 5797 },
    { ...item.readiness, configuredPort: 0 },
    { ...item.readiness, healthcheckPort: 65536 },
    { ...item.readiness, lastCheckIssue: 'timeout' },
  ])
    expect(containerHealthReason({ ...item, readiness } as ContainerReading)).not.toContain('PORT setting');
  expect(containerHealthReason({ ...item, health: 'healthy' })).not.toContain('could not connect');
  expect(containerHealthReason({ ...item, state: 'exited' })).not.toContain('PORT setting');
});

test('keeps missing or unsupported health diagnostics neutral for older servers', () => {
  for (const lastCheckIssue of [undefined, null, 'unknown', '__proto__']) {
    const reason = containerHealthReason({ ...container('unhealthy'), readiness: { lastCheckIssue } } as ContainerReading);
    expect(reason).toBe('The configured Docker healthcheck is failing.');
  }
  expect(containerHealthReason({ ...container('starting'), readiness: { lastCheckIssue: 'timeout' } } as ContainerReading)).toContain(
    'latest check timed out',
  );
});
test('keeps apps with no configured checks distinct from healthy checks', () => {
  expect(appDockerHealth([container('not-configured')])).toMatchObject({ state: 'running', label: 'Running', checked: 0 });
  expect(appDockerHealth([container('healthy')])).toMatchObject({ state: 'healthy', checked: 1 });
});
test('never masks failed, unknown, starting or stopped containers behind one healthy service', () => {
  for (const [health, state, expected] of [
    ['unhealthy', 'running', 'unhealthy'],
    ['unknown', 'running', 'unknown'],
    ['starting', 'running', 'starting'],
    ['not-configured', 'exited', 'partial'],
  ] as const)
    expect(appDockerHealth([container('healthy'), container(health, state)]).state).toBe(expected);
  expect(appDockerHealth([container('not-configured', 'exited')]).state).toBe('stopped');
  expect(appDockerHealth([]).state).toBe('unknown');
});

test('Home only observes semantic changes on the shared metrics query', () => {
  const initial = { available: true, sampledAt: 'one', omitted: 0, containers: [{ ...container('healthy'), appUrn: 'notes:store', cpuPercent: 2 }] };
  const next = { ...initial, sampledAt: 'two', containers: initial.containers.map((item) => ({ ...item, cpuPercent: 99 })) };
  expect(containerHealthView(next)).toEqual(containerHealthView(initial));
  expect(containerHealthView({ ...next, available: false })).not.toEqual(containerHealthView(initial));
  expect(containerHealthView({ ...next, containers: [container('unhealthy')] })).not.toEqual(containerHealthView(initial));
});
