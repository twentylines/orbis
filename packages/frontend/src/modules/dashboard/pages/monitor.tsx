import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import * as Tabs from '@radix-ui/react-tabs';
import { metricHistoryRanges, type MetricHistoryRange } from '@runtipi/common/schemas/metric-history';
import type { HostTemperature } from '@runtipi/common/schemas/host-sensors';
import { IconArrowDown, IconArrowUp, IconCpu, IconDatabase, IconDeviceDesktopAnalytics, IconNetwork } from '@tabler/icons-react';
import { useMetricHistory } from '@/desktop/metric-history';
import { useUnsavedWork } from '@/desktop/page-frame';
import { MonitorPerformance } from '../components/monitor-performance';
import { MetricChart } from '@/components/metric-chart/metric-chart';
import { hostCpuPercent, telemetryOptions } from '@/desktop/telemetry';
import { formatUptime } from '@/desktop/uptime';
import './monitor.css';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useConnectionStore } from '@/stores/connection-store';
import { HostDevices } from '../components/host-devices';
import { useHostReadings } from '../components/host-readings';
import { DeviceHistoryWorkspace, HistoryHelp } from '../components/host-device-history';
import { HostSensorsView } from '../components/host-sensors';
import { ChosenServer, useCluster } from '@/desktop/cluster';
import { ServerCards } from '@/desktop/server-cards';
import { useServerPath } from '@/desktop/cluster-data';
import { useDesktopPreferences } from '@/desktop/preferences';
import { RouteHeaderStatus } from '@/desktop/route-header-status';
import { SettingsDirtyIndicator } from '@/modules/settings/pages/settings-save';
import { bytes, rate, statusNetwork, usagePercent, cpuTemperature } from '../components/system-readings';
import { useDockSections } from '@/desktop/dock-sections';
import type { PageModule } from '@/desktop/page-modules';
import { ShownModules, showsModule, useShownModules } from '@/desktop/shown-modules';
import { highTemperature, highUsage, temperatureLimit } from '../components/system-health';
import { sensorOptions, useObserveSystemHealth } from '../components/use-system-health';
import { MonitorDisclosure, MonitorUsage } from '../components/monitor-usage';
import { DriveHealthView } from '../components/drive-health';
import { MonitorBoard } from '../monitor/monitor-board';
import { useThemed } from '@/modules/themes/theme-box';

import {
  MonitorChartLink,
  MonitorWorkspace,
  monitorMetricForHash,
  monitorPerformanceResource,
  monitorSections,
  type MonitorSection,
  monitorSection,
  sectionForHash,
  useMonitorChartFocus,
} from './monitor-navigation';

const percent = (value: number | null) => (value === null || !Number.isFinite(value) ? 'Unavailable' : `${value.toFixed(1)}%`);
const width = (value: number | null) => `${Math.min(100, Math.max(0, value ?? 0))}%`;

const panelClasses: Record<MonitorSection, string> = {
  overview: 'monitor-section-panel monitor-overview-panel',
  usage: 'monitor-section-panel',
  performance: 'monitor-section-panel',
  devices: 'monitor-section-panel monitor-devices-panel',
  drives: 'monitor-section-panel',
  sensors: 'monitor-section-panel',
};

const skeleton = <span className="orbis-skeleton" aria-hidden="true" />;
function SummaryStat({
  Icon,
  label,
  value,
  pending,
  children,
  ...link
}: Omit<ComponentProps<typeof MonitorChartLink>, 'children'> & {
  Icon: typeof IconCpu;
  label: string;
  value: number | null;
  pending: boolean;
  children: ReactNode;
}) {
  return (
    <div className="monitor-summary-stat" data-high={highUsage(value)}>
      <dt part="facts.name">
        <MonitorChartLink {...link}>
          <Icon size={18} aria-hidden="true" />
          <span className="orbis-control-label">{label}</span>
        </MonitorChartLink>
      </dt>
      <dd part="facts.value" className="monitor-summary-value" data-unavailable={value === null}>
        {pending ? skeleton : percent(value)}
      </dd>
      {children}
      <dd part="meter" className="workspace-meter" aria-hidden="true">
        <span part="meter.bar" style={{ width: width(value) }} />
      </dd>
    </div>
  );
}

function TemperatureReading({ sensor, stale }: { sensor: HostTemperature | null | undefined; stale: boolean }) {
  const critical = sensor ? highTemperature(sensor) : false;
  const limit = sensor ? temperatureLimit(sensor) : null;
  return (
    <dd part="facts.value" data-critical={critical}>
      {sensor?.celsius != null ? `${sensor.celsius.toFixed(1)} °C` : 'Unavailable'}
      {critical ? (
        <span className="monitor-temperature-critical">
          {stale ? 'High in last sample' : 'High'} · {limit?.toFixed(0)} °C threshold
        </span>
      ) : null}
    </dd>
  );
}

type Reading = { path: string; serverId?: string | null; live: boolean };

function useSystemReadings({ path, serverId, live }: Reading) {
  const visible = useWindowVisible();
  const streamFresh = useConnectionStore((state) => state.telemetryFresh);
  const telemetry = useQuery(telemetryOptions(visible, path, serverId, streamFresh, live));
  const sensors = useQuery(sensorOptions(visible, useServerPath()('/api/system/host-sensors')));
  return { telemetry, sensors };
}

/** Keeps the health observations of the session on every section, at a lower cadence away from the live charts. */
function HealthObserver(reading: Reading) {
  const { telemetry, sensors } = useSystemReadings(reading);
  useObserveSystemHealth(
    { telemetry: telemetry.data, sensors: sensors.data, telemetryError: telemetry.isError, sensorsError: sensors.isError },
    reading.path,
  );
  return null;
}

function useMonitorReadings(reading: Reading) {
  const { telemetry, sensors } = useSystemReadings(reading);
  const sample = telemetry.data;
  const cpuPercent = hostCpuPercent(sample?.cpu);
  const cpuSensor = cpuTemperature(sensors.data);
  const thermalReadings = sensors.data?.available
    ? sensors.data.temperatures.filter((sensor) => sensor.status === 'available' && sensor.celsius !== null)
    : [];
  const hottest = (pattern: RegExp) =>
    thermalReadings
      .filter((sensor) => pattern.test(`${sensor.chip} ${sensor.label}`))
      .sort((left, right) => (right.celsius ?? 0) - (left.celsius ?? 0))[0];
  const gpuTemperature = hottest(/amdgpu|nouveau|nvidia|radeon/i);
  const storageTemperature = hottest(/nvme|drivetemp|sata|disk/i);
  const delayedTemperature = sensors.isError || Boolean(sensors.data?.available && sensors.data.stale);
  const host = useHostReadings(reading.live);
  const currentHost = host.data?.available && !host.data.stale && !host.isError ? host.data : null;
  const hostDisk = currentHost?.filesystems.find((disk) => disk.mount === '/');
  const disk = hostDisk ?? sample?.filesystems.find((disk) => disk.mount === '/') ?? sample?.filesystems[0];
  const { totalBytes, availableBytes } = sample?.memory ?? {};
  const usedMemory = totalBytes != null && availableBytes != null ? totalBytes - availableBytes : null;
  const memoryPercent = usagePercent(usedMemory, totalBytes ?? null);
  const storagePercent = usagePercent(disk?.usedBytes ?? null, disk?.sizeBytes ?? null);
  const network = statusNetwork(currentHost ?? undefined, sample);
  const amount = (value: number | null, used: number | null | undefined, total: number | null | undefined) =>
    telemetry.isPending || value !== null ? (
      <dd part="facts.value" className="monitor-summary-detail">
        {telemetry.isPending ? skeleton : `${bytes(used ?? null)} / ${bytes(total ?? null)}`}
      </dd>
    ) : null;
  return {
    telemetry,
    sample,
    sensors,
    cpuPercent,
    cpuSensor,
    gpuTemperature,
    storageTemperature,
    delayedTemperature,
    currentHost,
    hostDisk,
    disk,
    totalBytes,
    usedMemory,
    memoryPercent,
    storagePercent,
    network,
    amount,
  };
}

/** Only what shows the readings of a second is drawn again with them, not the page around it. */
function Readings({ children, ...reading }: Reading & { children: (readings: ReturnType<typeof useMonitorReadings>) => ReactNode }) {
  return children(useMonitorReadings(reading));
}

export default function Monitor() {
  return (
    <ChosenServer>
      <MonitorLook />
    </ChosenServer>
  );
}

/** A theme draws Monitor from its sections. The look of Orbis has a page of its own. */
function MonitorLook() {
  const themed = useThemed();
  const arranged = useShownModules('monitor', null);
  const { selectedId } = useCluster();
  const path = useServerPath()('/api/system/telemetry');
  if (themed || arranged) return <ServerMonitor />;
  return (
    <div className="desktop-monitor">
      <HealthObserver path={path} serverId={selectedId} live={false} />
      <MonitorBoard />
    </div>
  );
}

function ServerMonitor() {
  const visible = useWindowVisible();
  const { selectedServer, selectedId, select, data: cluster } = useCluster();
  const { preferences, commit, syncState } = useDesktopPreferences();
  const [logicalEdit, setLogicalEdit] = useState<{ checked: boolean; pending: boolean } | null>(null);
  const saveLogicalProcessors = (checked: boolean) => {
    if (logicalEdit?.pending) return;
    setLogicalEdit({ checked, pending: true });
    void commit({ showLogicalProcessors: checked }).then(
      () => setLogicalEdit(null),
      () => setLogicalEdit({ checked, pending: false }),
    );
  };
  const telemetryPath = useServerPath()('/api/system/telemetry');
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const requestedSection = searchParams.get('section');
  const requestedMetric = searchParams.get('metric');
  const section = monitorSection(requestedSection, location.hash);
  const current = requestedSection || location.hash ? section : null;
  const shown = useShownModules('monitor', current);
  const inView = (id: MonitorSection) => (shown ? showsModule(shown, id) : section === id);
  useEffect(() => {
    const linkedSection = sectionForHash(location.hash);
    const linkedMetric = monitorMetricForHash(location.hash);
    if (!linkedSection || (requestedSection === linkedSection && (!linkedMetric || requestedMetric === linkedMetric))) return;
    const next = new URLSearchParams(searchParams);
    next.set('section', linkedSection);
    if (linkedMetric) next.set('metric', linkedMetric);
    navigate(
      { pathname: location.pathname, search: next.toString(), hash: location.hash },
      { replace: true, preventScrollReset: true, state: location.state },
    );
  }, [location.hash, location.pathname, location.state, navigate, requestedMetric, requestedSection, searchParams]);
  const changeSection = (value: string) => {
    if (!monitorSections.some((section) => section.value === value)) return;
    const next = new URLSearchParams(searchParams);
    next.set('section', value);
    navigate({ pathname: location.pathname, search: next.toString(), hash: '' }, { replace: !shown, preventScrollReset: true });
  };
  const showAll = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('section');
    navigate({ pathname: location.pathname, search: next.toString(), hash: '' });
  };
  useDockSections(
    shown
      ? null
      : {
          path: '/monitor',
          label: 'Monitor',
          items: monitorSections.map(({ value, label }) => ({ id: value, label })),
          current: section,
          choose: changeSection,
        },
  );
  const selectedRange = searchParams.get('range');
  const range: MetricHistoryRange = selectedRange && Object.hasOwn(metricHistoryRanges, selectedRange) ? (selectedRange as MetricHistoryRange) : '1h';
  const history = useMetricHistory(range, inView('performance') && monitorPerformanceResource(requestedMetric, location.hash) !== 'gpu');
  const liveReadings = inView('overview') || inView('performance') || inView('devices');
  const monitor = useRef<HTMLDivElement>(null);
  const cpuPreferencePending = syncState === 'loading';
  useMonitorChartFocus(monitor, section, useHostReadings(liveReadings).isPending, cpuPreferencePending);
  useUnsavedWork(logicalEdit !== null && !logicalEdit.pending);
  const serverName = selectedServer && !selectedServer.local ? selectedServer.name : preferences.serverName;

  const reading: Reading = { path: telemetryPath, serverId: selectedId, live: liveReadings };
  const panels: Record<MonitorSection, () => ReactNode> = {
    overview: () => (
      <Readings {...reading}>
        {({
          telemetry,
          sample,
          sensors,
          cpuPercent,
          cpuSensor,
          gpuTemperature,
          storageTemperature,
          delayedTemperature,
          hostDisk,
          disk,
          totalBytes,
          usedMemory,
          memoryPercent,
          storagePercent,
          network,
          amount,
        }) => (
          <>
            <header part="page.header" className="monitor-page-heading">
              <div>
                <h2 part="page.header.label">Overview</h2>
                <p part="page.header.detail">{serverName}</p>
              </div>
              <div
                part="status"
                {...(telemetry.isError ? { 'data-level': 'warning' } : telemetry.isPending ? { 'data-status': 'busy' } : undefined)}
                className="desktop-monitor-live-status"
              >
                <span
                  part="status.icon"
                  className={telemetry.isError ? 'desktop-live-dot desktop-live-dot-stale' : 'desktop-live-dot'}
                  aria-hidden="true"
                />
                <span part="status.label">{telemetry.isError ? 'Readings delayed' : telemetry.isPending ? 'Connecting' : 'Every second'}</span>
              </div>
            </header>
            {telemetry.isError ? (
              <div part="notice" data-level="error" className="workspace-message" role="alert">
                The server did not return a telemetry sample. Last values may be stale.{' '}
                <button part="button" type="button" onClick={() => telemetry.refetch()}>
                  Retry
                </button>
              </div>
            ) : null}
            <section part="card" className="desktop-host-overview" aria-label="Current system readings">
              <div className="desktop-host-overview-copy" key={selectedId}>
                <dl part="facts" className="monitor-summary-grid" aria-busy={telemetry.isPending}>
                  <SummaryStat resource="cpu" Icon={IconCpu} label="CPU" value={cpuPercent} pending={telemetry.isPending}>
                    <dd part="facts.value" className="monitor-summary-model">
                      {telemetry.isPending ? skeleton : sample?.cpu.model || 'CPU model not reported'}
                    </dd>
                    <dd part="facts.value" className="monitor-summary-detail">
                      Total utilisation
                    </dd>
                  </SummaryStat>
                  <SummaryStat resource="memory" Icon={IconDeviceDesktopAnalytics} label="Memory" value={memoryPercent} pending={telemetry.isPending}>
                    {amount(memoryPercent, usedMemory, totalBytes)}
                  </SummaryStat>
                  <SummaryStat
                    resource="storage"
                    coreStorage={!hostDisk}
                    Icon={IconDatabase}
                    label={hostDisk ? 'Storage' : 'Core storage'}
                    value={storagePercent}
                    pending={telemetry.isPending}
                  >
                    {amount(storagePercent, disk?.usedBytes, disk?.sizeBytes)}
                  </SummaryStat>
                  <div className="monitor-summary-stat monitor-summary-network">
                    <dt part="facts.name">
                      <MonitorChartLink resource="network">
                        <IconNetwork size={18} aria-hidden="true" />
                        <span className="orbis-control-label">{network?.label ?? 'Network'}</span>
                      </MonitorChartLink>
                    </dt>
                    <dd part="facts.value" className="monitor-summary-rate">
                      <IconArrowDown size={16} aria-hidden="true" />
                      <span className="visually-hidden">Download </span>
                      <span className="orbis-control-label">{rate(network?.rxBytesPerSecond)}</span>
                    </dd>
                    <dd part="facts.value" className="monitor-summary-rate">
                      <IconArrowUp size={16} aria-hidden="true" />
                      <span className="visually-hidden">Upload </span>
                      <span className="orbis-control-label">{rate(network?.txBytesPerSecond)}</span>
                    </dd>
                    <dd part="facts.value" className="monitor-summary-interface">
                      {network?.interface ?? 'No interface reading'}
                    </dd>
                  </div>
                </dl>
                <dl part="facts" className="monitor-system-facts">
                  <div>
                    <dt part="facts.name">Uptime</dt>
                    <dd part="facts.value">{formatUptime(sample?.cpu.uptimeSeconds)}</dd>
                  </div>
                  <div>
                    <dt part="facts.name">CPU clock</dt>
                    <dd part="facts.value">
                      {typeof sample?.cpu.reportedClockGHz === 'number' && Number.isFinite(sample.cpu.reportedClockGHz)
                        ? `${sample.cpu.reportedClockGHz.toFixed(2)} GHz`
                        : 'Unavailable'}
                    </dd>
                  </div>
                  <div>
                    <dt part="facts.name">Logical processors</dt>
                    <dd part="facts.value">{sample?.cpu.perCorePercent.length || 'Unavailable'}</dd>
                  </div>
                </dl>
              </div>
            </section>
            <div className="monitor-temperature-strip">
              <dl part="facts">
                <div>
                  <dt part="facts.name">CPU temperature</dt>
                  <TemperatureReading sensor={cpuSensor} stale={delayedTemperature} />
                </div>
                {gpuTemperature ? (
                  <div>
                    <dt part="facts.name">GPU temperature</dt>
                    <TemperatureReading sensor={gpuTemperature} stale={delayedTemperature} />
                  </div>
                ) : null}
                {storageTemperature ? (
                  <div>
                    <dt part="facts.name">Warmest drive</dt>
                    <TemperatureReading sensor={storageTemperature} stale={delayedTemperature} />
                  </div>
                ) : null}
              </dl>
              <p className="monitor-temperature-description">
                {sensors.isPending
                  ? 'Reading hardware sensors…'
                  : delayedTemperature
                    ? `Last reading${sensors.data?.available ? ` at ${new Date(sensors.data.sampledAt).toLocaleTimeString()}` : ''}. Refreshing hardware sensors…`
                    : sensors.data?.available === false
                      ? sensors.data.reason
                      : cpuSensor
                        ? `${/package id|tctl|tdie/i.test(cpuSensor.label) ? 'CPU package' : cpuSensor.label}${cpuSensor.criticalCelsius !== null ? ` · Critical at ${cpuSensor.criticalCelsius.toFixed(0)} °C` : ''}`
                        : 'No CPU temperature sensor is reported by this host.'}
              </p>
              {delayedTemperature && cpuSensor ? <span className="monitor-temperature-age">Readings delayed</span> : null}
              <button part="button" type="button" className="monitor-detail-action" onClick={() => changeSection('sensors')}>
                <span>Hardware details</span>
              </button>
            </div>
          </>
        )}
      </Readings>
    ),
    usage: () => <MonitorUsage key={telemetryPath} />,
    drives: () => <DriveHealthView key={selectedServer && !selectedServer.local ? selectedServer.id : 'local'} />,
    performance: () => (
      <Readings {...reading}>
        {({ telemetry, sample, sensors, delayedTemperature, currentHost }) => (
          <MonitorPerformance
            key={telemetryPath}
            sample={sample}
            telemetryPending={telemetry.isPending}
            host={currentHost ?? undefined}
            sensors={sensors.data}
            delayed={telemetry.isError}
            sensorsDelayed={delayedTemperature}
            history={history.data}
            loading={history.isPending}
            logicalProcessors={logicalEdit?.checked ?? preferences.showLogicalProcessors ?? true}
            onLogicalProcessorsChange={saveLogicalProcessors}
            savingLogicalProcessors={logicalEdit?.pending}
            historyControls={
              <>
                <div className="monitor-history-toolbar">
                  <div className="monitor-history-label">
                    <h3 part="section.title" className="monitor-chart-subtitle">
                      Recorded history
                    </h3>
                    <HistoryHelp label="Recorded on this server">
                      <p>
                        Readings are collected every ten seconds while Orbis is in use. Minute summaries are saved for seven days; longer ranges show
                        sample averages and peaks. Idle periods appear as gaps.
                      </p>
                      {history.data?.persistedThrough ? (
                        <p>Saved through {new Date(history.data.persistedThrough).toLocaleString()}.</p>
                      ) : (
                        <p>The first minute has not been saved yet.</p>
                      )}
                    </HistoryHelp>
                  </div>
                  <SelectionGroup as="fieldset" className="monitor-history-ranges">
                    <legend className="visually-hidden">History time range</legend>
                    {(
                      [
                        ['5m', '5 min'],
                        ['1h', '1 hour'],
                        ['24h', '24 hours'],
                        ['7d', '7 days'],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        part="button"
                        type="button"
                        key={value}
                        aria-pressed={range === value}
                        onClick={() => {
                          const next = new URLSearchParams(searchParams);
                          next.set('range', value);
                          setSearchParams(next, { replace: true, preventScrollReset: true });
                        }}
                      >
                        <span part="button.label" className="orbis-control-label">
                          {label}
                        </span>
                      </button>
                    ))}
                  </SelectionGroup>
                  <span className="monitor-history-resolution">
                    {range === '5m' ? 'Recent samples' : range === '1h' ? '1 min averages' : range === '24h' ? '5 min averages' : '30 min averages'}
                  </span>
                </div>
                <p className="monitor-history-caption">Gaps indicate missing readings or a change in source.</p>
                {history.isError ? (
                  <p part="notice" data-level="error" className="workspace-message" role="alert">
                    History could not be refreshed. Previous chart samples may be stale.{' '}
                    <button part="button" type="button" onClick={() => history.refetch()}>
                      Retry
                    </button>
                  </p>
                ) : null}
                {history.data?.storage === 'unavailable' ? (
                  <p part="notice" data-level="error" className="workspace-message" role="alert">
                    History storage is unavailable. Recent readings remain in memory and may be lost on restart.
                  </p>
                ) : null}
                {history.data && !history.data.collectorAvailable ? (
                  <output part="notice" data-level="warning" className="workspace-message">
                    History collection is interrupted. Charts contain the last recorded samples.
                  </output>
                ) : null}
              </>
            }
          />
        )}
      </Readings>
    ),
    devices: () => (
      <Readings {...reading}>
        {({ telemetry, sample, currentHost }) => (
          <DeviceHistoryWorkspace
            key={location.hash === '#device-history' ? location.key : 'devices'}
            initiallyOpen={location.hash === '#device-history'}
            searchParams={searchParams}
            host={currentHost ?? undefined}
          >
            {(openHistory) => (
              <>
                <HostDevices onHistory={openHistory} />
                <MonitorDisclosure
                  title="Additional storage and network readings"
                  openRequest={['#telemetry-disks-title', '#telemetry-network-title'].includes(location.hash) ? location.key : undefined}
                >
                  {sample ? (
                    <div className="desktop-telemetry-grid">
                      <section part="section" className="desktop-telemetry-disks" aria-labelledby="telemetry-disks-title">
                        <h2 part="section.title" id="telemetry-disks-title">
                          Orbis core storage
                        </h2>
                        {sample.filesystems.length ? (
                          <div part="list" className="desktop-telemetry-list">
                            {sample.filesystems.map((disk) => (
                              <div part="list.item" className="desktop-disk" key={`${disk.mount}-${disk.filesystem}`}>
                                <div>
                                  <strong part="list.item.label">{disk.mount}</strong>
                                  <small part="list.item.detail">{disk.filesystem}</small>
                                </div>
                                <span>
                                  {bytes(disk.usedBytes)} / {bytes(disk.sizeBytes)}
                                </span>
                                <div part="meter" className="workspace-meter">
                                  <span
                                    part="meter.bar"
                                    style={{
                                      width: width(disk.usedBytes !== null && disk.sizeBytes ? (disk.usedBytes / disk.sizeBytes) * 100 : null),
                                    }}
                                  />
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p part="empty">No filesystem readings available.</p>
                        )}
                      </section>
                      <section part="section" className="desktop-telemetry-network" aria-labelledby="telemetry-network-title">
                        <h2 part="section.title" id="telemetry-network-title">
                          Network
                        </h2>
                        <div className="desktop-network-charts">
                          <div>
                            <h3>↓ Download</h3>
                            <MetricChart
                              history={history.data}
                              field="download"
                              label="Network download"
                              color="color-mix(in srgb, var(--desktop-accent) 60%, var(--desktop-positive))"
                              loading={history.isPending}
                            />
                          </div>
                          <div>
                            <h3>↑ Upload</h3>
                            <MetricChart
                              history={history.data}
                              field="upload"
                              label="Network upload"
                              color="var(--desktop-accent)"
                              loading={history.isPending}
                            />
                          </div>
                        </div>
                        {sample.network.length ? (
                          <div part="list" className="desktop-telemetry-list">
                            {sample.network.map((item) => (
                              <div part="list.item" className="desktop-network" key={item.interface}>
                                <strong part="list.item.label">{item.interface}</strong>
                                <div className="desktop-telemetry-pair">
                                  <span>Download</span>
                                  <strong>{rate(item.rxBytesPerSecond)}</strong>
                                </div>
                                <div className="desktop-telemetry-pair">
                                  <span>Upload</span>
                                  <strong>{rate(item.txBytesPerSecond)}</strong>
                                </div>
                                <small>
                                  Received {bytes(item.receivedBytes)} · Sent {bytes(item.transmittedBytes)}
                                </small>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p part="empty">No network interface readings available.</p>
                        )}
                      </section>
                    </div>
                  ) : telemetry.isPending ? (
                    <p part="status" data-status="busy">
                      Loading core storage and network readings…
                    </p>
                  ) : (
                    <section part="section" className="desktop-telemetry-disks" aria-labelledby="telemetry-disks-title">
                      <h2 part="section.title" id="telemetry-disks-title">
                        Orbis core storage
                      </h2>
                      <p>Core storage and network readings are unavailable.</p>
                    </section>
                  )}
                </MonitorDisclosure>
              </>
            )}
          </DeviceHistoryWorkspace>
        )}
      </Readings>
    ),
    sensors: () => <HostSensorsView />,
  };
  const serverCards =
    select && (cluster?.servers.length ?? 0) > 1 ? <ServerCards label="Server to watch" selectedId={selectedId} onSelect={select} /> : null;
  const modules = monitorSections.map(
    ({ value, label, Icon }): PageModule<MonitorSection> => ({
      id: value,
      label,
      Icon,
      available: true,
      headed: value !== 'usage' && value !== 'performance',
      render: () => <div className={panelClasses[value]}>{panels[value]()}</div>,
    }),
  );

  return (
    <div className="desktop-monitor" data-cpu-preference-pending={cpuPreferencePending || undefined} ref={monitor}>
      <HealthObserver {...reading} />
      <RouteHeaderStatus>
        <SettingsDirtyIndicator
          dirty={visible && logicalEdit !== null && !logicalEdit.pending}
          pending={visible && (syncState === 'saving' || logicalEdit?.pending === true)}
          loading={visible && syncState === 'loading'}
        />
      </RouteHeaderStatus>
      {shown ? (
        <div className="monitor-sections" data-arranged>
          <div part="page.main" className="monitor-section-panels">
            {serverCards}
            <ShownModules
              page="monitor"
              shown={shown}
              modules={modules}
              current={current}
              open={changeSection}
              back={{ label: 'All readings', run: showAll }}
            />
          </div>
        </div>
      ) : (
        <MonitorWorkspace section={section} onSection={changeSection}>
          {serverCards}
          {monitorSections.map(({ value }) => (
            <Tabs.Content part="tab.panel" className={panelClasses[value]} key={value} value={value}>
              {panels[value]()}
            </Tabs.Content>
          ))}
        </MonitorWorkspace>
      )}
    </div>
  );
}
