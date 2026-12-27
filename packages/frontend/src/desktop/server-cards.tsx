import { useQueries } from '@tanstack/react-query';
import { IconServer } from '@tabler/icons-react';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { clusterRequest, useCluster } from './cluster';
import { useDesktopDisplay } from './preferences';
import { hostCpuPercent, type Telemetry } from './telemetry';
import { useWindowVisible } from './window-visibility';
import './server-cards.css';

/** An older server may answer without its memory. */
const memoryPercent = ({ memory }: Partial<Pick<Telemetry, 'memory'>>) => {
  const { totalBytes: total, availableBytes: available } = memory ?? {};
  return typeof total === 'number' && total > 0 && typeof available === 'number' && available >= 0 && available <= total
    ? ((total - available) / total) * 100
    : null;
};

function Gauge({ label, value }: { label: string; value: number | null | undefined }) {
  const known = typeof value === 'number' && Number.isFinite(value);
  const percent = known ? Math.round(Math.min(100, Math.max(0, value))) : null;
  return (
    <span className="server-gauge" data-high={percent !== null && percent >= 90}>
      <svg viewBox="0 0 40 40" aria-hidden="true">
        <circle cx="20" cy="20" r="17" pathLength="100" />
        <circle cx="20" cy="20" r="17" pathLength="100" style={{ strokeDashoffset: 100 - (percent ?? 0) }} data-empty={!percent} />
      </svg>
      <b>{percent ?? '–'}</b>
      <small>{label}</small>
      <span className="visually-hidden">{percent === null ? ' not known' : ' percent'}</span>
    </span>
  );
}

/** One card for each server. The lit one is chosen. */
export function ServerCards({
  label,
  selectedId,
  onSelect,
  disabled,
}: {
  label: string;
  selectedId: string;
  onSelect: (id: string) => void;
  disabled?: boolean;
}) {
  const servers = useCluster().data?.servers ?? [];
  const { preferences } = useDesktopDisplay();
  const visible = useWindowVisible();
  const readings = useQueries({
    queries: servers.map((server) => ({
      queryKey: ['cluster-server', server.id, 'telemetry'],
      queryFn: () => clusterRequest<Telemetry>(`/servers/${encodeURIComponent(server.id)}/read/telemetry`),
      enabled: visible,
      refetchInterval: 10_000,
      refetchIntervalInBackground: false,
      staleTime: 9000,
      retry: 1,
    })),
  });
  return (
    <SelectionGroup className="server-cards" role="radiogroup" aria-label={label}>
      {servers.map((server, index) => {
        const reading = readings[index];
        const sample = reading?.isError ? undefined : reading?.data;
        const chosen = server.id === selectedId;
        return (
          // biome-ignore lint/a11y/useSemanticElements: The shared selection follows buttons.
          <button
            key={server.id}
            type="button"
            role="radio"
            part="card"
            className="server-card"
            aria-checked={chosen}
            data-selection-active={chosen}
            data-away={reading?.isError || undefined}
            disabled={disabled}
            onClick={() => onSelect(server.id)}
          >
            <IconServer size={22} stroke={1.6} aria-hidden="true" />
            <span className="server-card-copy">
              <strong>
                <WrapWords text={server.local ? preferences.serverName : server.name} />
              </strong>
              <small>{reading?.isError ? 'Offline' : server.local ? 'This server' : 'Paired'}</small>
            </span>
            <Gauge label="CPU" value={sample && hostCpuPercent(sample.cpu)} />
            <Gauge label="Memory" value={sample && memoryPercent(sample)} />
          </button>
        );
      })}
    </SelectionGroup>
  );
}
