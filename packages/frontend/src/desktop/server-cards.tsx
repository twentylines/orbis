import type { HostTelemetry } from '@runtipi/common/schemas';
import { useQueries } from '@tanstack/react-query';
import { ServerMark } from '@/components/server-mark/server-mark';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { readJson } from '@/lib/dashboard-json';
import { bytes, rate, statusNetwork, usagePercent } from '@/modules/dashboard/components/system-readings';
import { useThemed } from '@/modules/themes/theme-box';
import { useConnectionStore } from '@/stores/connection-store';
import { useCluster } from './cluster';
import { useDesktopDisplay } from './preferences';
import { arrangeServers } from './server-arrangement';
import { awayWords, useServerStates } from './server-state';
import { ServerStrip } from './server-strip';
import { WakeServer } from './wake-server';
import { hostCpuPercent, telemetryOptions, type Telemetry } from './telemetry';
import { useWindowVisible } from './window-visibility';

export type ServerReading = 'cpu' | 'memory' | 'storage' | 'network';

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
  const cpu = sample?.cpu ? hostCpuPercent(sample.cpu) : null;
  const network = sample?.network ? statusNetwork(host, sample) : null;
  return {
    meters: [
      { key: 'cpu', label: 'CPU', value: cpu, detail: chipName(sample?.cpu?.model) || (cpu === null ? '' : 'Total use') },
      { key: 'memory', label: 'Memory', value: usagePercent(used, totalBytes), detail: amount(used, totalBytes) },
      {
        key: 'storage',
        label: 'Storage',
        value: usagePercent(disk?.usedBytes ?? null, disk?.sizeBytes ?? null),
        detail: amount(disk?.usedBytes, disk?.sizeBytes),
      },
    ] satisfies { key: ServerReading; label: string; value: number | null; detail: string }[],
    download: network?.rxBytesPerSecond == null ? '–' : rate(network.rxBytesPerSecond),
  };
}

/** The name of the chip without what every chip has in its name. */
export const chipName = (model: string | null | undefined) =>
  (model ?? '')
    .replace(/\((?:r|tm)\)|\bcpu\b|\bprocessor\b|@.*$|\b\d+-core\b|\bwith .*$|\b(?:\d+th|1st|2nd|3rd) gen\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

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
  /** Makes buttons of the readings of the chosen server. */
  onReading?: (reading: ServerReading) => void;
};

/** Cards belong to the look of Orbis. A theme chooses a computer with its own drop-down list. */
export function ServerCards(props: Props) {
  return useThemed() ? <ServerList {...props} /> : <Cards {...props} />;
}

export function ServerList({ label, selectedId, onSelect, disabled, low }: Props) {
  const servers = useCluster().data?.servers ?? [];
  const { preferences } = useDesktopDisplay();
  const chosen = servers.find(({ id, local }) => id === selectedId && !local);
  const [state] = useServerStates(chosen ? [chosen] : []);
  const list = (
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
  return (
    <div className="server-list-row">
      {list}
      {chosen ? <WakeServer id={chosen.id} name={chosen.name} suspended={state?.label === 'Suspended'} /> : null}
    </div>
  );
}

const thisServer = { id: '', name: '', local: true };

/** One card for each server. The chosen one opens and shows its readings. */
function Cards({ label, selectedId, onSelect, disabled, low, onReading }: Props) {
  const listed = useCluster().data?.servers;
  const servers = listed?.length ? listed : onReading ? [thisServer] : [];
  const { preferences } = useDesktopDisplay();
  const visible = useWindowVisible();
  const streamFresh = useConnectionStore((state) => state.telemetryFresh);
  const readings = useQueries({
    queries: servers.map((server) => ({
      ...telemetryOptions(visible, readPath(server, 'telemetry'), server.id, streamFresh),
      refetchInterval:
        server.local && streamFresh ? (false as const) : ({ state }: { state: { status: string } }) => (state.status === 'error' ? 4000 : 10_000),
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
        refetchInterval: server.id === selectedId || servers.length === 1 ? 10_000 : (false as const),
        refetchIntervalInBackground: false,
        staleTime: server.id === selectedId || servers.length === 1 ? 9000 : Number.POSITIVE_INFINITY,
        retry: false,
      };
    }),
  });
  const states = useServerStates(listed ?? []);
  return (
    <ServerStrip
      label={label}
      index={Math.max(
        0,
        servers.findIndex(({ id }) => id === selectedId),
      )}
      count={servers.length}
      arrange={(width) => arrangeServers(servers.length, width, low)}
    >
      {servers.map((server, index) => {
        const reading = readings[index];
        const away = reading?.isError === true;
        const host = away ? undefined : hosts[index]?.data;
        const { meters, download } = readingsOf(away ? undefined : reading?.data, host);
        const chosen = server.id === selectedId || servers.length === 1;
        const name = server.local ? preferences.serverName : server.name;
        const state = states[index];
        const kind = away || (state?.kind === 'checking' && state.label !== 'Checking') ? awayWords(state) : server.local ? 'This server' : 'Paired';
        const spoken = meters.slice(0, 2).map(({ label, value }) => `${label} ${whole(value) ?? 'not known'}${value === null ? '' : ' percent'}`);
        const Reading = onReading ? 'button' : 'span';
        const press = (key: ServerReading) =>
          onReading && {
            type: 'button' as const,
            tabIndex: chosen ? 0 : -1,
            onClick: () => onReading(key),
          };
        return (
          <div
            key={server.local ? 'local' : server.id}
            part="card"
            className="server-card"
            data-chosen={chosen || undefined}
            data-away={away || undefined}
            data-live={Boolean(onReading) || undefined}
          >
            {servers.length > 1 ? (
              // biome-ignore lint/a11y/useSemanticElements: A card holds more than a native radio can.
              <button
                type="button"
                role="radio"
                className="server-card-hit"
                aria-label={[name, kind, ...(away ? [] : spoken)].join(', ')}
                aria-checked={chosen}
                tabIndex={chosen ? 0 : -1}
                disabled={disabled}
                onClick={() => onSelect(server.id)}
              />
            ) : null}
            <span className="server-card-face" aria-hidden={servers.length > 1 || undefined}>
              <ServerMark id={server.id} />
              <span className="server-card-copy">
                <strong>
                  <WrapWords text={name} />
                </strong>
                <small>{kind}</small>
              </span>
              <span className="server-card-bars" aria-hidden="true">
                {meters.slice(0, 2).map(({ key, value }) => (
                  <Bar key={key} value={value} />
                ))}
              </span>
            </span>
            <span className="server-card-readings" aria-hidden={!onReading || !chosen || undefined}>
              {meters.map(({ key, label, value, detail }) => (
                <Reading key={key} {...press(key)}>
                  <small>{label}</small>
                  <b>{value === null ? '–' : `${whole(value)}%`}</b>
                  <small className="server-card-detail">{detail}</small>
                  <Bar value={value} />
                </Reading>
              ))}
              <Reading {...press('network')}>
                <small>Download</small>
                <b>{download}</b>
              </Reading>
            </span>
            {server.local ? null : <WakeServer id={server.id} name={name} suspended={state?.label === 'Suspended'} />}
          </div>
        );
      })}
    </ServerStrip>
  );
}
