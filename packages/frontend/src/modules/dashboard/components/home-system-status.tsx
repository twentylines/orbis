import { useQuery } from '@tanstack/react-query';
import { useContext } from 'react';
import { Link } from 'react-router';
import { IconArrowsDownUp, IconClock, IconDeviceDesktopAnalytics } from '@tabler/icons-react';
import { ContainerReadings as ContainerResources } from '@/components/container-resources/container-readings';
import { ClusterContext } from '@/desktop/cluster-context';
import { useServerPath } from '@/desktop/cluster-data';
import { pairedHomeSchedule, telemetryOptions } from '@/desktop/telemetry';
import { formatUptime } from '@/desktop/uptime';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useConnectionStore } from '@/stores/connection-store';
import { useHostReadings } from './host-readings';
import { SystemGauges } from './system-gauges';
import { rate, statusBytes, statusNetwork } from './system-readings';
import { useNetworkWarmup } from './network-rate-warmup';
import { previewGpu } from './home-gpu-preview';
import { sensorOptions, useObserveSystemHealth } from './use-system-health';

export function NetworkSummary({ network, visible }: { network: ReturnType<typeof statusNetwork>; visible: boolean }) {
  const measuring = useNetworkWarmup(network, visible);
  return (
    <section className="workspace-network" aria-label={network?.label ?? 'Network'}>
      <span className="workspace-network-heading">
        <IconArrowsDownUp size={17} aria-hidden="true" /> <span className="orbis-control-label">{network?.label ?? 'Network'}</span>
      </span>
      {network ? (
        <strong className="workspace-network-interface">
          {network.interface}
          {network.speedMbps !== null ? (
            <small>{network.speedMbps >= 1000 ? `${(network.speedMbps / 1000).toFixed(1)} Gbps` : `${network.speedMbps} Mbps`} link</small>
          ) : null}
        </strong>
      ) : null}
      <div className="workspace-network-direction">
        <small>Download</small>
        <strong className="workspace-network-rate">{measuring ? 'Measuring…' : rate(network?.rxBytesPerSecond ?? null)}</strong>
        {network ? <small>{statusBytes(network.receivedBytes)} received</small> : null}
      </div>
      <div className="workspace-network-direction">
        <small>Upload</small>
        <strong className="workspace-network-rate">{measuring ? 'Measuring…' : rate(network?.txBytesPerSecond ?? null)}</strong>
        {network ? <small>{statusBytes(network.transmittedBytes)} sent</small> : null}
      </div>
    </section>
  );
}

export function HomeSystemStatus() {
  const visible = useWindowVisible();
  const streamFresh = useConnectionStore((state) => state.telemetryFresh);
  const serverId = useContext(ClusterContext)?.selectedServer?.id;
  const path = useServerPath();
  const telemetryPath = path('/api/system/telemetry');
  const remote = telemetryPath !== '/api/system/telemetry';
  const system = useQuery({ ...telemetryOptions(visible, telemetryPath, serverId, streamFresh), ...(remote ? pairedHomeSchedule : {}) });
  const sensors = useQuery(sensorOptions(visible, path('/api/system/host-sensors')));
  useObserveSystemHealth(
    { telemetry: system.data, sensors: sensors.data, telemetryError: system.isError, sensorsError: sensors.isError },
    telemetryPath,
  );
  const host = useHostReadings(true, true);
  const currentHost = host.data?.available && !host.data.stale && !host.isError ? host.data : null;
  const hostDisk = currentHost?.filesystems.find((filesystem) => filesystem.mount === '/');
  const disk = hostDisk ?? system.data?.filesystems.find((filesystem) => filesystem.mount === '/') ?? system.data?.filesystems[0];
  const diskLabel = hostDisk ? 'Storage' : 'Core storage';
  const memoryTotal = system.data?.memory.totalBytes;
  const memoryFree = system.data?.memory.availableBytes;
  const memoryAvailable =
    typeof memoryTotal === 'number' &&
    Number.isFinite(memoryTotal) &&
    memoryTotal > 0 &&
    typeof memoryFree === 'number' &&
    Number.isFinite(memoryFree) &&
    memoryFree >= 0 &&
    memoryFree <= memoryTotal;
  const memoryUsed = memoryAvailable ? memoryTotal - memoryFree : null;
  const cpuPercent = system.data?.cpu.scope === 'host-proc' ? system.data.cpu.totalPercent : null;
  const network = statusNetwork(host.isError ? undefined : host.data, system.data);
  const gpus = sensors.data?.available && !sensors.data.stale && !sensors.isError ? sensors.data.gpus : [];
  const demoGpu = previewGpu(import.meta.env.VITE_ORBIS_SNAPSHOT_NAME, import.meta.env.VITE_ORBIS_PREVIEW_GPU, system.data?.sampledAt);
  return (
    <section className="workspace-activity" aria-labelledby="workspace-activity-title">
      <div className="workspace-section-heading">
        <div>
          <h2 id="workspace-activity-title">System status</h2>
        </div>
        <Link to="/monitor" aria-label="Expand System status">
          <IconDeviceDesktopAnalytics size={21} aria-hidden="true" />
        </Link>
      </div>
      {system.isError ? (
        <div part="notice" data-level="error" className="workspace-message" role="alert">
          System readings are unavailable.{' '}
          <button type="button" onClick={() => system.refetch()}>
            Retry
          </button>
        </div>
      ) : (
        <div className="workspace-metrics">
          <SystemGauges
            cpu={cpuPercent ?? null}
            clockGHz={system.data?.cpu.reportedClockGHz}
            memoryUsed={memoryUsed}
            memoryTotal={memoryAvailable ? memoryTotal : null}
            memoryScope={system.data?.memory.scope}
            diskUsed={disk?.usedBytes ?? null}
            diskTotal={disk?.sizeBytes ?? null}
            diskLabel={diskLabel}
            gpus={gpus.length ? gpus : (demoGpu ?? [])}
          />
          <div className="workspace-uptime">
            <span>
              <IconClock size={18} aria-hidden="true" /> <span className="orbis-control-label">Uptime</span>
            </span>
            <strong>{system.data ? formatUptime(system.data.cpu.uptimeSeconds) : '—'}</strong>
          </div>
          <NetworkSummary network={network} visible={visible} />
        </div>
      )}
      <ContainerResources compact home />
    </section>
  );
}
