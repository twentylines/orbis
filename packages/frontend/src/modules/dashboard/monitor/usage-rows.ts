import { orbisServiceLabel, type ContainerReading } from '@runtipi/common/schemas/container-telemetry';
import { appDockerHealth } from '@/desktop/container-health';

export type KnownApp = { urn: string; name: string; running: boolean };
export type UsageRow = {
  id: string;
  name: string;
  urn?: string;
  /** The own services of Orbis. */
  own?: boolean;
  cpuPercent: number | null;
  memoryBytes: number | null;
  health: ReturnType<typeof appDockerHealth>;
  containers: ContainerReading[];
};

const sum = (values: (number | null)[]) => {
  const known = values.filter((value) => value !== null);
  return known.length ? known.reduce((total, value) => total + value, 0) : null;
};

/** One row for each app, with everything its containers use together. */
export function usageRows(containers: ContainerReading[], apps: KnownApp[]) {
  const names = new Map(apps.map(({ urn, name }) => [urn, name]));
  const groups = new Map<string, ContainerReading[]>();
  for (const item of containers) {
    const id = item.appUrn ?? (orbisServiceLabel(item) ? 'orbis' : `container ${item.name}`);
    groups.set(id, [...(groups.get(id) ?? []), item]);
  }
  const rows = [...groups].map(([id, items]): UsageRow => {
    const urn = items[0]?.appUrn ?? undefined;
    return {
      id,
      urn,
      own: id === 'orbis' || undefined,
      name: urn
        ? (names.get(urn) ?? items[0]?.displayName ?? urn.split(':')[0] ?? urn)
        : id === 'orbis'
          ? 'Orbis'
          : (items[0]?.displayName ?? items[0]?.name ?? id),
      cpuPercent: sum(items.map(({ cpuPercent }) => cpuPercent)),
      memoryBytes: sum(items.map(({ memoryBytes }) => memoryBytes)),
      health: appDockerHealth(items),
      containers: items,
    };
  });
  const stopped = rows.filter(({ health }) => health.state === 'stopped').map(({ id, name, urn }) => ({ id, name, urn }));
  // A stopped app may have no container left.
  const gone = apps.filter(({ urn, running }) => !running && !groups.has(urn)).map(({ urn, name }) => ({ id: urn, name, urn }));
  return {
    rows: rows.filter(({ health }) => health.state !== 'stopped'),
    stopped: [...stopped, ...gone].sort((left, right) => left.name.localeCompare(right.name)),
  };
}

export const needsCare = ({ health }: Pick<UsageRow, 'health'>) => ['unhealthy', 'starting', 'partial'].includes(health.state);
/** What a row says below its name. A row that is well says nothing. */
export const complaint = ({ health }: Pick<UsageRow, 'health'>) => (needsCare({ health }) ? health.label : undefined);

type Metric = 'cpuPercent' | 'memoryBytes';
export const byUse =
  (sort: Metric) =>
  <T extends { name: string } & Record<Metric, number | null>>(left: T, right: T) =>
    (right[sort] ?? -1) - (left[sort] ?? -1) || left.name.localeCompare(right.name);
