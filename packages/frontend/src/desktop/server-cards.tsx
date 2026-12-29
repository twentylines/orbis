import type { HostTelemetry } from '@runtipi/common/schemas';
import { useQueries } from '@tanstack/react-query';
import { IconDeviceLaptop, IconServer } from '@tabler/icons-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { readJson } from '@/lib/dashboard-json';
import { bytes, rate, statusNetwork, usagePercent } from '@/modules/dashboard/components/system-readings';
import { useThemed } from '@/modules/themes/theme-box';
import { useConnectionStore } from '@/stores/connection-store';
import { useCluster } from './cluster';
import { useDesktopDisplay } from './preferences';
import { arrangeServers } from './server-arrangement';
import { ServerStrip } from './server-strip';
import { hostCpuPercent, telemetryOptions, type Telemetry } from './telemetry';
import { useWindowVisible } from './window-visibility';

const readPath = (server: { id: string; local?: boolean }, resource: 'telemetry' | 'host-telemetry') =>
  server.local ? `/api/system/${resource}` : `/api/cluster/servers/${encodeURIComponent(server.id)}/read/${resource}`;

function readingsOf(sample: Telemetry | undefined, host: HostTelemetry | undefined) {
  // An older server may answer without its memory or its drives.
  const { totalBytes = null, availableBytes = null } = sample?.memory ?? {};
  const used = totalBytes !== null && availableBytes !== null ? totalBytes - availableBytes : null;
  const root = ({ mount }: { mount: string }) => mount === '/';
  const disk = (host?.available ? host.filesystems.find(root) : undefined) ?? sample?.filesystems?.find(root) ?? sample?.filesystems?.[0];
  const amount = (part: number | null | undefined, whole: number | null | undefined) =>
    part != null && whole ? `${bytes(part)} of ${bytes(whole)}` : '';
  const cpu = sample ? hostCpuPercent(sample.cpu) : null;
  const network = sample?.network ? statusNetwork(host, sample) : null;
  return {
    meters: [
      { label: 'CPU', value: cpu, detail: cpu === null ? '' : 'Total use' },
      { label: 'Memory', value: usagePercent(used, totalBytes), detail: amount(used, totalBytes) },
      { label: 'Storage', value: usagePercent(disk?.usedBytes ?? null, disk?.sizeBytes ?? null), detail: amount(disk?.usedBytes, disk?.sizeBytes) },
    ],
    download: network?.rxBytesPerSecond == null ? '–' : rate(network.rxBytesPerSecond),
  };
}

const whole = (value: number | null) => (value === null ? null : Math.round(Math.min(100, Math.max(0, value))));

function Bar({ value }: { value: number | null }) {
  const percent = whole(value) ?? 0;
  return (
    <span className="server-bar" data-high={percent >= 90 || undefined}>
      <i style={{ inlineSize: `${percent}%` }} />
    </span>
  );
}

type Props = {
  label: string;
  selectedId: string;
  onSelect: (id: string) => void;
  disabled?: boolean;
  /** A popup has no room for tall cards. */
  low?: boolean;
};

/** Cards belong to the look of Orbis. A theme chooses a computer with its own drop-down list. */
export function ServerCards(props: Props) {
  return useThemed() ? <ServerList {...props} /> : <Cards {...props} />;
}

export function ServerList({ label, selectedId, onSelect, disabled, low }: Props) {
  const servers = useCluster().data?.servers ?? [];
  const { preferences } = useDesktopDisplay();
  return (
    <Select value={selectedId} onValueChange={onSelect} disabled={disabled}>
      <SelectTrigger label={label} className={low ? 'server-list' : 'server-list server-list-inline'}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {servers.map((server) => (
          <SelectItem key={server.id} value={server.id}>
            {server.local ? preferences.serverName : server.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** One card for each server. The chosen one opens and shows its readings. */
function Cards({ label, selectedId, onSelect, disabled, low }: Props) {
  const servers = useCluster().data?.servers ?? [];
  const { preferences } = useDesktopDisplay();
  const visible = useWindowVisible();
  const streamFresh = useConnectionStore((state) => state.telemetryFresh);
  const readings = useQueries({
    queries: servers.map((server) => ({
      ...telemetryOptions(visible, readPath(server, 'telemetry'), server.id, streamFresh),
      refetchInterval: server.local && streamFresh ? (false as const) : 10_000,
      staleTime: 9000,
      retry: 1,
    })),
  });
  const hosts = useQueries({
    queries: servers.map((server) => {
      const path = readPath(server, 'host-telemetry');
      return {
        queryKey: ['host-telemetry', path],
        queryFn: ({ signal }: { signal: AbortSignal }) => readJson<HostTelemetry>(path, signal, 'Unable to read host devices'),
        enabled: visible,
        // The other cards only need to know what kind of computer it is.
        refetchInterval: server.id === selectedId ? 10_000 : (false as const),
        refetchIntervalInBackground: false,
        staleTime: server.id === selectedId ? 9000 : Number.POSITIVE_INFINITY,
        retry: false,
      };
    }),
  });
  return (
    <ServerStrip
      label={label}
      index={servers.findIndex(({ id }) => id === selectedId)}
      count={servers.length}
      arrange={(width) => arrangeServers(servers.length, width, low)}
    >
      {servers.map((server, index) => {
        const reading = readings[index];
        const away = reading?.isError === true;
        const host = away ? undefined : hosts[index]?.data;
        const { meters, download } = readingsOf(away ? undefined : reading?.data, host);
        const chosen = server.id === selectedId;
        const Machine = hosts[index]?.data?.available && hosts[index].data.battery ? IconDeviceLaptop : IconServer;
        const spoken = meters
          .slice(0, 2)
          .map(({ label: name, value }) => `${name} ${whole(value) ?? 'not known'}${value === null ? '' : ' percent'}`);
        return (
          // biome-ignore lint/a11y/useSemanticElements: A card holds more than a native radio can.
          <button
            key={server.id}
            type="button"
            role="radio"
            part="card"
            className="server-card"
            aria-checked={chosen}
            tabIndex={chosen ? 0 : -1}
            data-away={away || undefined}
            disabled={disabled}
            onClick={() => onSelect(server.id)}
          >
            <span className="server-card-face">
              <Machine stroke={1.5} aria-hidden="true" />
              <span className="server-card-copy">
                <strong>
                  <WrapWords text={server.local ? preferences.serverName : server.name} />
                </strong>
                <small>{away ? 'Offline' : server.local ? 'This server' : 'Paired'}</small>
              </span>
              <span className="server-card-bars" aria-hidden="true">
                {meters.slice(0, 2).map(({ label: name, value }) => (
                  <Bar key={name} value={value} />
                ))}
              </span>
            </span>
            <span className="server-card-readings" aria-hidden="true">
              {meters.map(({ label: name, value, detail }) => (
                <span key={name}>
                  <small>{name}</small>
                  <b>{value === null ? '–' : `${whole(value)}%`}</b>
                  <small className="server-card-detail">{detail}</small>
                  <Bar value={value} />
                </span>
              ))}
              <span>
                <small>Download</small>
                <b>{download}</b>
              </span>
            </span>
            {away ? null : <span className="visually-hidden">{`, ${spoken.join(', ')}`}</span>}
          </button>
        );
      })}
    </ServerStrip>
  );
}
