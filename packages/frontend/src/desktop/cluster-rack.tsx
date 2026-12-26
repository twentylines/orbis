import { useReducedMotion } from '@/desktop/motion-preferences';
import { useEffect, useRef, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { Link } from 'react-router';
import { IconPlus, IconX } from '@tabler/icons-react';
import * as Dialog from '@radix-ui/react-dialog';
import { useDesktopDisplay } from './preferences';
import { hostCpuPercent, type Telemetry } from './telemetry';
import { OrbisMotionConfig } from './motion-config';
import { RackDeck } from './rack-deck';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { clusterRequest, useCluster, type ServerReading } from './cluster';
import './cluster.css';

function useRackReadings(enabled: boolean, readings?: Record<string, ServerReading>) {
  const cluster = useCluster();
  const servers = cluster.data?.servers ?? [];
  const samples = useQueries({
    queries: servers.map((server) => ({
      queryKey: ['cluster-server', server.id, 'telemetry'],
      queryFn: () => clusterRequest<Telemetry>(`/servers/${encodeURIComponent(server.id)}/read/telemetry`),
      enabled,
      staleTime: 9000,
      refetchInterval: enabled ? 10000 : false,
      refetchIntervalInBackground: false,
      retry: false,
    })),
  });
  return Object.fromEntries(
    servers.map((server, index) => {
      const query = samples[index];
      const sample = query?.isError ? undefined : query?.data;
      const total = sample?.memory.totalBytes;
      const available = sample?.memory.availableBytes;
      return [
        server.id,
        query?.isError
          ? { cpu: null, memory: null, online: false }
          : (readings?.[server.id] ??
            (sample
              ? {
                  cpu: hostCpuPercent(sample.cpu),
                  memory: typeof total === 'number' && total > 0 && typeof available === 'number' ? (1 - available / total) * 100 : null,
                  online: true,
                }
              : undefined)),
      ];
    }),
  );
}

export function ServerSelector({
  open,
  onOpenChange,
  returnFocus,
  selectedId,
  onSelect,
  purpose = 'switch',
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
  returnFocus?: () => HTMLElement | null;
  selectedId?: string;
  onSelect?: (id: string) => void;
  purpose?: 'switch' | 'install';
}) {
  const cluster = useCluster();
  const { preferences } = useDesktopDisplay();
  const readings = useRackReadings(open);
  const reduceMotion = useReducedMotion();
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!open && closing.current) clearTimeout(closing.current);
    return () => {
      if (closing.current) clearTimeout(closing.current);
    };
  }, [open]);
  const choose = (id: string) => {
    if (onSelect) onSelect(id);
    else cluster.select(id);
    if (closing.current) clearTimeout(closing.current);
    if (reduceMotion) onOpenChange(false);
    else closing.current = setTimeout(() => onOpenChange(false), 340);
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="cluster-selector-backdrop" data-purpose={purpose} />
        <Dialog.Content
          part="popover"
          className="cluster-selector orbis-theme"
          data-purpose={purpose}
          data-desktop-preset={preferences.preset}
          onOpenAutoFocus={(event) => {
            const content = event.target;
            const rack = content instanceof HTMLElement ? content.querySelector<HTMLElement>('.cluster-rack-stage') : null;
            if (rack) {
              event.preventDefault();
              rack.focus({ preventScroll: true });
            }
          }}
          onCloseAutoFocus={(event) => {
            const opener = returnFocus?.();
            const target = opener?.isConnected
              ? opener
              : document.querySelector<HTMLElement>('.bar-chip, .cluster-switcher, .desktop-dock-item[aria-current="page"]');
            if (target) {
              event.preventDefault();
              target.focus({ preventScroll: true });
            }
          }}
        >
          <div className="cluster-selector-heading">
            <div>
              <span className="cluster-dialog-kicker">{purpose === 'install' ? 'Install on a server' : 'Switch server'}</span>
              <Dialog.Title>
                <WrapWords text={cluster.data?.name || preferences.serverName} />
              </Dialog.Title>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="cluster-selector-close" aria-label="Close server selector">
                <IconX size={20} aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>
          <Dialog.Description className="visually-hidden">
            {purpose === 'install'
              ? 'Select the server that will run this app.'
              : 'Browse the 3D rack and select a server to view its apps and status.'}
          </Dialog.Description>
          <div className="cluster-selector-body">
            <OrbisMotionConfig>
              <RackDeck
                servers={cluster.data?.servers ?? []}
                localName={preferences.serverName}
                selectedId={selectedId ?? cluster.selectedId}
                readings={readings}
                onSelect={choose}
                showMerged={purpose === 'switch'}
                entrance
              />
            </OrbisMotionConfig>
            {purpose === 'switch' && cluster.data?.role !== 'member' ? (
              <Link className="cluster-pair-link" to="/settings?tab=cluster" onClick={() => onOpenChange(false)}>
                <IconPlus size={17} aria-hidden="true" />
                <span className="orbis-control-label">Pair a server</span>
              </Link>
            ) : null}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ServerRack({
  readings,
  cpu,
  memory,
  online,
}: {
  readings?: Record<string, ServerReading>;
  cpu?: number | null;
  memory?: number | null;
  online?: boolean;
}) {
  const cluster = useCluster();
  const { preferences } = useDesktopDisplay();
  const [engaged, setEngaged] = useState(false);
  const currentReadings =
    cluster.selectedId && (cpu !== undefined || memory !== undefined)
      ? { ...readings, [cluster.selectedId]: { cpu: cpu ?? null, memory: memory ?? null, online } }
      : readings;
  const liveReadings = useRackReadings(engaged, currentReadings);
  return (
    <div className="cluster-rack">
      {cluster.data?.role !== 'standalone' ? (
        <div className="cluster-rack-caption">
          <strong>{cluster.data?.name || preferences.serverName}</strong>
          <span>
            {cluster.data?.servers.length ?? 1} server{(cluster.data?.servers.length ?? 1) === 1 ? '' : 's'}
          </span>
        </div>
      ) : null}
      {cluster.data?.servers.length ? (
        <OrbisMotionConfig>
          <RackDeck
            servers={cluster.data.servers}
            localName={preferences.serverName}
            selectedId={cluster.selectedId}
            readings={liveReadings}
            onSelect={cluster.select}
            onEngagedChange={setEngaged}
            standalone={cluster.data.role === 'standalone'}
          />
        </OrbisMotionConfig>
      ) : (
        <output className="cluster-rack-loading">{cluster.isError ? 'Server list unavailable' : 'Loading servers…'}</output>
      )}
    </div>
  );
}
