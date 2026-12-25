export type ContainerReading = {
  id: string;
  name: string;
  displayName?: string;
  appUrn: string | null;
  service: string | null;
  state: string;
  health: 'healthy' | 'unhealthy' | 'starting' | 'not-configured' | 'unknown';
  /** A helper of an app that did its work and ended well. */
  finished?: true;
  readiness?: {
    failingStreak: number | null;
    lastCheckExitCode: number | null;
    lastCheckAt: string | null;
    intervalSeconds: number | null;
    startPeriodSeconds: number | null;
    oomKilled: boolean | null;
    restartCount: number | null;
    lastCheckIssue?: 'connection' | 'timeout' | 'dns' | 'permission' | 'http-auth' | 'http-error' | 'command-missing' | null;
    healthcheckPort?: number | null;
    configuredPort?: number | null;
  } | null;
  cpuPercent: number | null;
  memoryBytes: number | null;
  memoryLimitBytes: number | null;
  receivedBytes: number | null;
  transmittedBytes: number | null;
  blockReadBytes: number | null;
  blockWriteBytes: number | null;
  statsAvailable: boolean;
};

// Docker names and Compose service keys are part of the upgrade and recovery
// contract. Only translate known infrastructure pairs for presentation.
const orbisServices = new Map([
  ['runtipi', 'Orbis'],
  ['runtipi-db', 'Orbis Database'],
  ['runtipi-queue', 'Orbis Queue'],
  ['runtipi-reverse-proxy', 'Orbis Reverse Proxy'],
]);

export function orbisServiceLabel({ name, service, appUrn }: Pick<ContainerReading, 'name' | 'service' | 'appUrn'>) {
  return !appUrn && service === name ? orbisServices.get(name) : undefined;
}

export type ContainerTelemetry = {
  sampledAt: string;
  available: boolean;
  containers: ContainerReading[];
  omitted: number;
};
