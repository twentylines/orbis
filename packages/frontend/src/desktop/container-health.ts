import type { ContainerReading, ContainerTelemetry } from '@runtipi/common/schemas';

type HealthReading = Pick<ContainerReading, 'appUrn' | 'state' | 'health' | 'finished'>;
export function containerHealthView({ available, containers }: ContainerTelemetry) {
  return {
    available,
    containers: containers.map(({ appUrn, state, health, finished }) => ({ appUrn, state, health, ...(finished && { finished }) })),
  };
}
export type HealthView = ReturnType<typeof containerHealthView>;

const snapshots = new WeakMap<HealthView, Map<string, ReturnType<typeof appDockerHealth>>>();
export function appHealthSnapshot(telemetry: HealthView | undefined, urn: string, stale = false): ReturnType<typeof appDockerHealth> {
  if (stale || (telemetry && !telemetry.available)) return { state: 'unknown', label: 'Docker unavailable', checked: 0, total: 0 };
  if (!telemetry) return { state: 'unknown', label: 'Checking Docker', checked: 0, total: 0 };
  let health = snapshots.get(telemetry);
  if (!health) {
    const groups = new Map<string, HealthReading[]>();
    for (const container of telemetry.containers) {
      if (!container.appUrn) continue;
      const group = groups.get(container.appUrn) ?? [];
      group.push(container);
      groups.set(container.appUrn, group);
    }
    health = new Map([...groups].map(([key, containers]) => [key, appDockerHealth(containers)]));
    snapshots.set(telemetry, health);
  }
  return health.get(urn) ?? appDockerHealth([]);
}

const healthStates: Record<string, 'running' | 'busy' | 'stopped' | 'failed' | undefined> = {
  healthy: 'running',
  running: 'running',
  starting: 'busy',
  stopped: 'stopped',
  unhealthy: 'failed',
};
type Health = { state: string; paused?: boolean };
/** The state a theme sees. An app that is only partly up is a warning. */
export const healthMark = ({ state, paused }: Health) =>
  state === 'partial' ? { 'data-level': 'warning' as const } : { 'data-status': paused ? ('paused' as const) : healthStates[state] };

/** One state for the tile and for the words on it. */
export const appMark = (shown: string, health: Health) =>
  shown === 'running'
    ? healthMark(['unhealthy', 'partial'].includes(health.state) ? health : { state: 'running' })
    : shown === 'stopped'
      ? healthMark({ state: 'stopped', paused: health.paused })
      : { 'data-status': shown === 'missing' ? undefined : ('busy' as const) };

export function sameAppHealth(a: ReturnType<typeof appDockerHealth>, b: ReturnType<typeof appDockerHealth>) {
  return a.state === b.state && a.label === b.label && a.paused === b.paused && a.checked === b.checked && a.total === b.total;
}

export function displayedAppStatus<T extends string>(status: T, health: ReturnType<typeof appDockerHealth>): T | 'restarting' | 'stopped' {
  if (status !== 'running') return status;
  if (health.label === 'Restarting') return 'restarting';
  return health.state === 'stopped' || health.label === 'Container failed' ? 'stopped' : status;
}

export function appDockerHealth(all: HealthReading[]): Health & { label: string; checked: number; total: number } {
  const working = all.filter((item) => !item.finished);
  const containers = working.length ? working : all;
  const coverage = {
    checked: containers.filter((item) => ['healthy', 'unhealthy', 'starting'].includes(item.health)).length,
    total: containers.length,
  };
  if (!containers.length) return { state: 'unknown', label: 'No container', ...coverage };
  if (containers.some((item) => item.state === 'dead')) return { state: 'unhealthy', label: 'Container failed', ...coverage };
  if (containers.some((item) => item.state === 'restarting')) return { state: 'starting', label: 'Restarting', ...coverage };
  const running = containers.filter((item) => item.state === 'running');
  if (!running.length)
    return { state: 'stopped', label: 'Stopped', ...(containers.every((item) => item.state === 'paused') && { paused: true }), ...coverage };
  if (running.length !== containers.length) return { state: 'partial', label: 'Partly stopped', ...coverage };
  if (running.some((item) => item.health === 'unhealthy')) return { state: 'unhealthy', label: 'Unhealthy', ...coverage };
  if (running.some((item) => item.health === 'starting')) return { state: 'starting', label: 'Readiness pending', ...coverage };
  if (running.some((item) => item.health === 'unknown')) return { state: 'unknown', label: 'Health unknown', ...coverage };
  const checked = running.filter((item) => item.health !== 'not-configured');
  if (checked.length && checked.every((item) => item.health === 'healthy')) return { state: 'healthy', label: 'Healthy', ...coverage };
  return { state: 'running', label: 'Running', ...coverage };
}

const checkExplanations = {
  connection: 'The latest check could not connect to its target.',
  timeout: 'The latest check timed out.',
  dns: 'The latest check could not resolve its target address.',
  permission: 'The latest check was denied permission.',
  'http-auth': 'The latest check was refused by authentication or access rules.',
  'http-error': 'The latest check received an HTTP error.',
  'command-missing': 'The latest check could not find its command.',
};
const validPort = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535;

export function containerHealthReason(item: ContainerReading) {
  if (item.readiness?.oomKilled) return 'Docker stopped this container after it exceeded its memory limit.';
  if (item.state === 'restarting')
    return `Docker is restarting the process${item.readiness?.restartCount ? ` · ${item.readiness.restartCount} restarts recorded` : ''}. Check the app logs for the exit reason.`;
  if (item.state === 'dead') return 'Docker reports that this container has failed.';
  if (item.state !== 'running') return `Container state: ${item.state}.`;
  if (item.health === 'not-configured') return 'No Docker healthcheck is configured.';
  if (item.health === 'healthy') return 'The configured Docker healthcheck is passing.';
  if (item.health === 'unknown') return 'Docker did not return a healthcheck result.';
  const readiness = item.readiness;
  const issue = readiness?.lastCheckIssue;
  const port = readiness?.healthcheckPort;
  const configured = readiness?.configuredPort;
  const portDetail =
    issue === 'connection' && validPort(port) && validPort(configured) && port !== configured
      ? `This check targets port ${port}; the app's PORT setting is ${configured}.`
      : null;
  const details = [
    readiness?.failingStreak ? `${readiness.failingStreak} consecutive failed checks` : null,
    readiness?.lastCheckExitCode !== null && readiness?.lastCheckExitCode !== undefined ? `last exit code ${readiness.lastCheckExitCode}` : null,
    readiness?.intervalSeconds ? `checks every ${readiness.intervalSeconds} seconds` : null,
    item.health === 'starting' && readiness?.startPeriodSeconds ? `${readiness.startPeriodSeconds}-second startup grace period` : null,
  ].filter(Boolean);
  const summary =
    item.health === 'starting' ? 'The process is running; Docker has not confirmed readiness yet.' : 'The configured Docker healthcheck is failing.';
  return [
    summary,
    issue && Object.hasOwn(checkExplanations, issue) ? checkExplanations[issue] : null,
    portDetail,
    details.length ? `${details.join(' · ')}.` : null,
  ]
    .filter(Boolean)
    .join(' ');
}
