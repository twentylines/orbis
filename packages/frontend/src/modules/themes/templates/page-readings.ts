import type { HostTelemetry } from '@runtipi/common/schemas';
import type { HostProcesses } from '@runtipi/common/schemas/host-processes';
import { lists as knownLists } from '@runtipi/common/schemas/theme/registry';
import { orbisServiceLabel } from '@runtipi/common/schemas/container-telemetry';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import type { WidgetRow, WidgetValue } from '@runtipi/common/schemas/widgets';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { SearchAppsDto } from '@/api-client';
import { searchAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { useCluster } from '@/desktop/cluster';
import { useServerPath } from '@/desktop/cluster-data';
import { appDockerHealth } from '@/desktop/container-health';
import { useContainerTelemetry } from '@/desktop/containers';
import { workingApps, workOf } from '@/desktop/app-task';
import { useTasks } from '@/desktop/tasks';
import { hostCpuPercent, telemetryOptions, type Telemetry } from '@/desktop/telemetry';
import { useWindowVisible } from '@/desktop/window-visibility';
import { readJson } from '@/lib/dashboard-json';
import { useHostReadings } from '@/modules/dashboard/components/host-readings';
import { sensorOptions } from '@/modules/dashboard/components/use-system-health';
import { statusNetwork, usagePercent } from '@/modules/dashboard/components/system-readings';
import { storeLabel } from '@/modules/app/components/app-source/app-source';
import { useConnectionStore } from '@/stores/connection-store';
import { categoryName, listsWork } from './theme-scope';

type Values = Record<string, WidgetValue | undefined>;
export type Readings = { values: Values; lists: Record<string, WidgetRow[]>; readings: number };

const system = [
  'cpu.percent',
  'cpu.live',
  'cpu.model',
  'cpu.speed',
  'cpu.cores',
  'memory.percent',
  'memory.used',
  'memory.total',
  'memory.free',
  'memory.live',
  'swap.used',
  'swap.total',
  'uptime.seconds',
  'network.download',
  'network.upload',
  'download.live',
  'upload.live',
  'cores',
];
const adapters = ['network', 'network.download', 'network.upload', 'download.live', 'upload.live'];
/** What a page reads as often as it changes, instead of the slower readings every widget shares. */
export const liveNames: ReadonlySet<string> = new Set([
  ...system,
  ...adapters,
  'processes',
  'processes.count',
  'containers',
  'containers.count',
  'running',
  'catalogue',
  'sensors',
  'servers',
]);

const most = 240;
const pause = 10_000;
type Tape = { at: string; count: number; lines: Map<string, number[]> };
const tapes = new Map<string, Tape>();
/** The readings of the last minutes. The same sample counts once, and after a longer pause the line begins again. */
export function record(place: string, at: string, readings: Record<string, number | null | undefined>): Tape {
  const before = tapes.get(place);
  if (before?.at === at) return before;
  const goesOn = before && Math.abs(Date.parse(at) - Date.parse(before.at)) < pause;
  const lines = new Map<string, number[]>();
  for (const [name, value] of Object.entries(readings)) {
    const line = goesOn ? (before.lines.get(name) ?? []) : [];
    lines.set(name, typeof value === 'number' ? [...line, value].slice(-most) : line);
  }
  const tape = { at, count: (before?.count ?? 0) + 1, lines };
  tapes.set(place, tape);
  return tape;
}

const known = (value: number | null | undefined) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const row = (entry: Record<string, WidgetValue | undefined>) =>
  Object.fromEntries(Object.entries(entry).filter((pair): pair is [string, WidgetValue] => pair[1] !== undefined));

function systemValues(sample: Telemetry | undefined, host: HostTelemetry | undefined, place: string): Readings {
  if (!sample) return { values: {}, lists: {}, readings: 0 };
  const { cpu, memory } = sample;
  const percent = hostCpuPercent(cpu);
  const [total, free] = [known(memory.totalBytes), known(memory.availableBytes)];
  const used = total !== undefined && free !== undefined ? total - free : undefined;
  const memoryPercent = usagePercent(used ?? null, total ?? null);
  const network = statusNetwork(host, sample);
  const [swap, swapFree] = [known(memory.swapTotalBytes), known(memory.swapFreeBytes)];
  const { count, lines } = record(place, sample.sampledAt, {
    cpu: percent,
    memory: memoryPercent,
    download: network?.rxBytesPerSecond,
    upload: network?.txBytesPerSecond,
    ...Object.fromEntries(cpu.perCorePercent.map((core, at) => [`core ${at}`, core])),
  });
  return {
    values: {
      'cpu.percent': percent ?? undefined,
      'cpu.model': cpu.model || undefined,
      'cpu.speed': known(cpu.reportedClockGHz) === undefined ? undefined : `${cpu.reportedClockGHz?.toFixed(2)} GHz`,
      'cpu.cores': cpu.perCorePercent.length || undefined,
      'cpu.live': lines.get('cpu'),
      'memory.percent': memoryPercent ?? undefined,
      'memory.used': used,
      'memory.total': total,
      'memory.free': free,
      'memory.live': lines.get('memory'),
      ...(swap ? { 'swap.total': swap, 'swap.used': swapFree === undefined ? undefined : swap - swapFree } : {}),
      'uptime.seconds': known(cpu.uptimeSeconds),
      'network.download': known(network?.rxBytesPerSecond),
      'network.upload': known(network?.txBytesPerSecond),
      'download.live': lines.get('download'),
      'upload.live': lines.get('upload'),
    },
    lists: {
      cores: cpu.perCorePercent.map((core, at) =>
        row({ id: `core:${at}`, title: `CPU ${at}`, percent: known(core), live: lines.get(`core ${at}`) ?? [] }),
      ),
    },
    readings: count,
  };
}

const speedOf = (mbps: number | null) => (mbps === null || mbps <= 0 ? undefined : mbps >= 1000 ? `${mbps / 1000} Gbps` : `${mbps} Mbps`);
const adapterStates = { up: 'Connected', down: 'Not connected', unknown: 'Not known' };
function adapterRows(host: HostTelemetry | undefined, place: string): WidgetRow[] {
  if (!host?.available) return [];
  const own = host.network.filter(({ interface: name }) => !/^(?:lo$|veth|docker|br-)/.test(name));
  const share = ({ rxBytesPerSecond: received, txBytesPerSecond: sent, speedMbps }: (typeof own)[number]) =>
    speedMbps && received !== null && sent !== null ? Math.min(100, ((received + sent) * 8) / (speedMbps * 10_000)) : null;
  const { lines } = record(`${place} adapters`, host.sampledAt, Object.fromEntries(own.map((item) => [item.interface, share(item)])));
  return own.map((item) =>
    row({
      id: `adapter:${item.interface}`,
      title: item.interface,
      percent: share(item) ?? undefined,
      speed: speedOf(item.speedMbps),
      received: known(item.rxBytesPerSecond),
      sent: known(item.txBytesPerSecond),
      state: adapterStates[item.state],
      live: lines.get(item.interface) ?? [],
    }),
  );
}

export function processRows(data: HostProcesses | undefined, cores: number): WidgetRow[] {
  if (!data?.available) return [];
  const all = new Map([...data.byMemory, ...data.byCpu].map((process) => [process.pid, process]));
  return [...all.values()].map(({ pid, name, cpuPercent, memoryBytes }) =>
    row({ id: `process:${pid}`, title: name, pid, cpu: cpuPercent === null ? undefined : cpuPercent / Math.max(1, cores), memory: memoryBytes }),
  );
}

export function catalogueRows(
  found: SearchAppsDto['data'],
  installed: ReadonlySet<string>,
  nameOf: (category: string) => string,
  working: ReadonlyMap<string, TaskRecord> = new Map(),
): WidgetRow[] {
  return found.map(({ urn, name, short_desc, categories, store, created_at, ...app }) => {
    const here = app.installed === true || installed.has(`app:${urn}`);
    const [first] = categories;
    return row({
      id: `app:${urn}`,
      title: name,
      icon: urn,
      detail: short_desc || undefined,
      category: first && nameOf(first),
      categoryId: categories.join(' ') || undefined,
      source: store && storeLabel(store),
      installed: here,
      state: here ? 'Installed' : 'Not installed',
      added: created_at > 0 ? created_at : undefined,
      ...workOf(working.get(urn)),
    });
  });
}

const sum = (numbers: (number | null)[]) => {
  const found = numbers.filter((number) => number !== null);
  return found.length ? found.reduce((all, number) => all + number, 0) : undefined;
};
const inWords = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** The readings behind the names of one page. Nothing is asked for what the page does not show. */
export function usePageReadings(names: ReadonlySet<string>, apps: readonly WidgetRow[]): Readings {
  const visible = useWindowVisible();
  const { data: cluster, selectedId, selectedServer } = useCluster();
  const paths = useServerPath();
  const wants = (wanted: readonly string[]) => wanted.some((name) => names.has(name));
  const place = paths('/api/system/telemetry');
  const telemetryFresh = useConnectionStore((state) => state.telemetryFresh);
  const ofContainers = wants(['containers', 'containers.count', 'running']);
  const sample = useQuery(
    telemetryOptions(visible && wants([...system, 'processes', 'containers', 'running']), place, selectedId, telemetryFresh, wants(system)),
  ).data;
  const host = useHostReadings(wants(adapters)).data;
  const processPath = paths('/api/system/host-processes');
  const processes = useQuery<HostProcesses>({
    queryKey: ['host-processes', processPath],
    queryFn: ({ signal }) => readJson(processPath, signal, 'Unable to read host processes'),
    enabled: visible && wants(['processes', 'processes.count']),
    refetchInterval: ({ state: { data } }) => (data?.available && (data.compared > 0 || !data.readable) ? 10_000 : 2000),
    refetchIntervalInBackground: false,
  }).data;
  const containers = useContainerTelemetry('metrics', ofContainers).data?.containers;
  const sensors = useQuery(sensorOptions(visible && names.has('sensors'), paths('/api/system/host-sensors'))).data;
  const { t } = useTranslation();
  const found = useQuery({
    ...searchAppsOptions({ query: { pageSize: knownLists.catalogue.limit } }),
    enabled: names.has('catalogue'),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  }).data?.data;
  const tasks = useTasks(names.has('catalogue') && listsWork(names)).data?.tasks;
  const catalogue = useMemo(
    () => catalogueRows(found ?? [], new Set(apps.map(({ id }) => String(id))), (category) => categoryName(category, t), workingApps(tasks)),
    [found, apps, t, tasks],
  );
  const cores = sample?.cpu.perCorePercent.length ?? 1;
  // Containers and what runs belong to the server the page shows; the lists of apps hold those of every one.
  const prefix = !selectedServer || selectedServer.local ? 'app:' : `app:${selectedServer.id}/`;

  const now = useMemo(() => systemValues(sample, host, place), [sample, host, place]);
  const adapterList = useMemo(() => adapterRows(host, place), [host, place]);
  const processList = useMemo(() => processRows(processes, cores), [processes, cores]);
  const containerList = useMemo(
    () =>
      (containers ?? []).map((container) => {
        const app = apps.find(({ id }) => id === `${prefix}${container.appUrn}`);
        return row({
          id: `container:${container.id}`,
          title: orbisServiceLabel(container) ?? container.displayName ?? container.name,
          app: app && String(app.title),
          icon: app && String(app.icon),
          cpu: container.cpuPercent === null ? undefined : container.cpuPercent / Math.max(1, cores),
          memory: known(container.memoryBytes),
          status: container.state === 'running' ? 'running' : 'stopped',
          state: container.health === 'unhealthy' ? 'Not healthy' : inWords(container.state),
        });
      }),
    [containers, apps, cores, prefix],
  );
  const runningList = useMemo(
    () =>
      apps.flatMap((app) => {
        const id = String(app.id);
        if (app.status === 'stopped' || app.status === 'missing' || !id.startsWith(prefix) || id.slice(prefix.length).includes('/')) return [];
        const own = (containers ?? []).filter(({ appUrn }) => `${prefix}${appUrn}` === id);
        const failing = own.length > 0 && appDockerHealth(own).state === 'unhealthy';
        return [
          {
            ...app,
            ...(failing && { status: 'failed', state: 'Not responding' }),
            ...row({
              cpu: own.length ? (sum(own.map(({ cpuPercent }) => cpuPercent)) ?? 0) / Math.max(1, cores) : undefined,
              memory: sum(own.map(({ memoryBytes }) => memoryBytes)),
            }),
          },
        ];
      }),
    [apps, containers, cores, prefix],
  );
  return {
    values: {
      ...now.values,
      'processes.count': processes?.available ? processes.scanned : undefined,
      'containers.count': containers?.filter(({ state }) => state === 'running').length,
    },
    lists: {
      ...now.lists,
      network: adapterList,
      processes: processList,
      containers: containerList,
      running: runningList,
      catalogue,
      sensors: sensors?.available
        ? sensors.temperatures.map(({ id, label, chip, celsius }) =>
            row({ id: `sensor:${id}`, title: label, detail: chip, temperature: known(celsius) }),
          )
        : [],
      servers: (cluster?.servers ?? []).map(({ id, name, url, local }) =>
        row({
          id: `server:${id}`,
          title: name,
          address: url || (local ? window.location.host : undefined),
          here: local,
          state: local ? 'This server' : 'Paired',
        }),
      ),
    },
    readings: now.readings,
  };
}
