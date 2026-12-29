import type { ReactNode } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import type { HostSensors, HostTelemetry, MetricHistory } from '@runtipi/common/schemas';
import { IconCpu, IconDeviceDesktopAnalytics, IconNetwork, IconCircuitResistor } from '@tabler/icons-react';
import type { Telemetry } from '@/desktop/telemetry';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { MetricChart } from '@/components/metric-chart/metric-chart';
import { CpuPerformance, CpuRecordedChart, useCpuHistory } from './cpu-performance';
import { LiveMetricChart, useLiveSamples } from './live-metric-chart';
import { percentReading, rateReading } from './logical-processor-history';
import { memoryFacts, memorySlots, memorySpeed, memoryTitle, networkFacts, processorFacts, liveProcessorFacts, type Fact } from './hardware-facts';
import { GpuReadings } from './gpu-readings';
import { statusBytes, statusNetwork, usagePercent } from './system-readings';
import { highUsage } from './system-health';
import { monitorPerformanceResource } from '../pages/monitor-navigation';

const resources = [
  { value: 'cpu', label: 'CPU', Icon: IconCpu },
  { value: 'memory', label: 'Memory', Icon: IconCircuitResistor },
  { value: 'network', label: 'Network', Icon: IconNetwork },
  { value: 'gpu', label: 'GPU', Icon: IconDeviceDesktopAnalytics },
] as const;
const rate = (value?: number | null) => (rateReading(value ?? null) === null ? 'Unavailable' : `${statusBytes(value ?? null)}/s`);

const MoreFacts = ({ values }: { values: Fact[] }) =>
  values.length ? (
    <dl part="facts" className="monitor-resource-facts">
      {values.map(([name, value]) => (
        <div key={name}>
          <dt part="facts.name">{name}</dt>
          <dd part="facts.value">{value}</dd>
        </div>
      ))}
    </dl>
  ) : null;

function GpuLiveChart({ sampledAt, utilisation }: { sampledAt: string; utilisation: number | null }) {
  const samples = useLiveSamples(sampledAt, 'gpu', [percentReading(utilisation)]);
  return samples.some((point) => point.values[0] != null) ? <LiveMetricChart label="GPU utilisation" samples={samples} gapMs={45_000} /> : null;
}

export function MonitorPerformance({
  sample,
  telemetryPending = false,
  host,
  sensors,
  delayed,
  sensorsDelayed,
  history,
  loading,
  historyControls,
  logicalProcessors,
  onLogicalProcessorsChange,
  savingLogicalProcessors,
}: {
  sample?: Telemetry;
  telemetryPending?: boolean;
  host?: HostTelemetry;
  sensors?: HostSensors;
  delayed: boolean;
  sensorsDelayed: boolean;
  history?: MetricHistory;
  loading: boolean;
  historyControls: ReactNode;
  logicalProcessors?: boolean;
  onLogicalProcessorsChange?: (checked: boolean) => void;
  savingLogicalProcessors?: boolean;
}) {
  const [params, setParams] = useSearchParams();
  const { hash } = useLocation();
  const resource = monitorPerformanceResource(params.get('metric'), hash);
  const cpuHistory = useCpuHistory(sample);
  const total = sample?.memory.totalBytes ?? null;
  const available = sample?.memory.availableBytes ?? null;
  const used = total !== null && available !== null && usagePercent(total - available, total) !== null ? total - available : null;
  const usedPercent = usagePercent(used, total);
  const swapTotal = sample?.memory.swapTotalBytes ?? null;
  const swapFree = sample?.memory.swapFreeBytes ?? null;
  const swapUsed = swapTotal !== null && swapFree !== null && swapFree <= swapTotal ? swapTotal - swapFree : null;
  const network = statusNetwork(host, sample);
  const memorySamples = useLiveSamples(sample?.sampledAt, sample?.memory.scope ?? '', [usedPercent]);
  const networkTime = network?.scope === 'host' && host?.available ? host.sampledAt : sample?.sampledAt;
  const networkIdentity = JSON.stringify([network?.scope, network?.interface, network && 'historyId' in network ? network.historyId : null]);
  const networkSamples = useLiveSamples(networkTime, networkIdentity, [
    rateReading(network?.rxBytesPerSecond ?? null),
    rateReading(network?.txBytesPerSecond ?? null),
  ]);
  const { hardware = undefined, load = undefined, network: connections = [] } = host?.available ? host : {};
  const modules = hardware?.memory;
  const connection = connections.find((item) => item.interface === network?.interface);
  const resourceDelayed = resource === 'network' && network?.scope === 'host' ? false : delayed;
  return (
    <div className="monitor-performance">
      <SelectionGroup as="fieldset" className="monitor-resource-tabs">
        <legend className="visually-hidden">Performance resource</legend>
        {resources.map(({ value, label, Icon }) => (
          <button
            part="button"
            type="button"
            key={value}
            aria-pressed={resource === value}
            onClick={() =>
              setParams(
                (previous) => {
                  const next = new URLSearchParams(previous);
                  next.set('metric', value);
                  return next;
                },
                { replace: true, preventScrollReset: true },
              )
            }
          >
            <Icon part="button.icon" size={18} aria-hidden="true" />{' '}
            <span part="button.label" className="orbis-control-label">
              {label}
            </span>
          </button>
        ))}
      </SelectionGroup>
      {resource !== 'gpu' && resourceDelayed ? (
        <output part="notice" data-level="warning" className="monitor-resource-note">
          Readings are delayed. Values are from the last received sample.
        </output>
      ) : null}
      {resource === 'cpu' ? (
        <div className="monitor-performance-live">
          {sample ? (
            <CpuPerformance
              sample={sample}
              live={cpuHistory}
              history={history}
              loading={loading}
              historyControls={historyControls}
              logicalProcessors={logicalProcessors}
              onLogicalProcessorsChange={onLogicalProcessorsChange}
              savingLogicalProcessors={savingLogicalProcessors}
            />
          ) : (
            <section part="section" aria-labelledby="telemetry-cpu-title">
              <h2 part="section.title" id="telemetry-cpu-title">
                CPU
              </h2>
              <p part="empty" className="monitor-resource-empty">
                {telemetryPending ? 'Loading CPU readings…' : 'CPU readings are unavailable.'}
              </p>
              {historyControls}
              <CpuRecordedChart history={history} loading={loading} />
            </section>
          )}
          <MoreFacts values={[...liveProcessorFacts(load), ...processorFacts(hardware)]} />
        </div>
      ) : null}
      {resource === 'memory' ? (
        <section part="section" className="monitor-memory" data-high={highUsage(usedPercent)} aria-labelledby="telemetry-memory-title">
          <header className="monitor-resource-heading">
            <div>
              <h2 part="section.title" id="telemetry-memory-title">
                Memory
              </h2>
              <p>
                {total === null
                  ? 'Memory capacity not reported'
                  : `${statusBytes(total)} ${sample?.memory.scope === 'host-proc' ? 'total system memory' : sample?.memory.scope === 'cgroup' ? 'LXC memory limit' : sample?.memory.scope === 'containers' ? 'capacity · estimated from Docker containers' : 'runtime memory'}`}
              </p>
            </div>
            <span part="status" className="monitor-sample-label">
              {resourceDelayed ? 'Last reported' : 'Every second'}
            </span>
          </header>
          <div className="desktop-telemetry-lead" data-high={highUsage(usedPercent)}>
            <strong>{usedPercent === null ? 'Unavailable' : `${usedPercent.toFixed(1)}%`}</strong>
            <span>In use · {statusBytes(used)}</span>
          </div>
          <p className="monitor-processor-caption">Last 60 seconds · 0–100%. Gaps mean missing readings.</p>
          <LiveMetricChart label="Memory utilisation" samples={memorySamples} />
          <dl part="facts" className="monitor-resource-facts">
            <div>
              <dt part="facts.name">In use</dt>
              <dd part="facts.value">{statusBytes(used)}</dd>
            </div>
            <div>
              <dt part="facts.name">Available</dt>
              <dd part="facts.value">{statusBytes(available)}</dd>
            </div>
            <div>
              <dt part="facts.name">{sample?.memory.scope === 'host-proc' ? 'Installed capacity' : 'Reported capacity'}</dt>
              <dd part="facts.value">{statusBytes(total)}</dd>
            </div>
            <div>
              <dt part="facts.name">Swap used</dt>
              <dd part="facts.value">{statusBytes(swapUsed)}</dd>
            </div>
            <div>
              <dt part="facts.name">Swap capacity</dt>
              <dd part="facts.value">{statusBytes(swapTotal)}</dd>
            </div>
          </dl>
          <MoreFacts
            values={[
              ...(modules
                ? (
                    [
                      ['Memory', memoryTitle(modules)],
                      ['Speed', memorySpeed(modules) ?? ''],
                      ['Slots used', memorySlots(modules) ?? ''],
                      ['Form factor', modules.form ?? ''],
                    ] as Fact[]
                  ).filter(([, value]) => value)
                : []),
              ...memoryFacts(hardware, load, null),
            ]}
          />
          {historyControls}
          <MetricChart
            history={history}
            field="memory"
            label={
              sample?.memory.scope === 'cgroup'
                ? 'LXC memory utilisation'
                : sample?.memory.scope === 'containers'
                  ? 'Estimated container memory utilisation'
                  : sample?.memory.scope === 'runtime'
                    ? 'Core memory utilisation'
                    : 'Host memory utilisation'
            }
            color="var(--desktop-accent)"
            loading={loading}
          />
        </section>
      ) : null}
      {resource === 'network' ? (
        <section part="section" aria-labelledby="monitor-network-title">
          <header className="monitor-resource-heading">
            <div>
              <h2 part="section.title" id="monitor-network-title">
                Network
              </h2>
              <p>
                {network?.interface ?? 'No interface reported'}
                {network?.speedMbps != null ? ` · ${network.speedMbps.toLocaleString()} Mbps link` : ''}
              </p>
            </div>
            <span part="status" className="monitor-sample-label">
              {resourceDelayed ? 'Last reported' : 'Every second'}
            </span>
          </header>
          <dl part="facts" className="monitor-resource-facts monitor-network-live">
            <div>
              <dt part="facts.name">Download</dt>
              <dd part="facts.value">{rate(network?.rxBytesPerSecond)}</dd>
            </div>
            <div>
              <dt part="facts.name">Upload</dt>
              <dd part="facts.value">{rate(network?.txBytesPerSecond)}</dd>
            </div>
            <div>
              <dt part="facts.name">Received</dt>
              <dd part="facts.value">{statusBytes(network?.receivedBytes ?? null)}</dd>
            </div>
            <div>
              <dt part="facts.name">Sent</dt>
              <dd part="facts.value">{statusBytes(network?.transmittedBytes ?? null)}</dd>
            </div>
          </dl>
          {connection ? (
            <MoreFacts values={[...(connection.adapter ? ([['Adapter', connection.adapter]] as Fact[]) : []), ...networkFacts(connection)]} />
          ) : null}
          <p part="notice" className="monitor-resource-note">
            {network?.scope === 'host'
              ? 'Counters are for the named host interface.'
              : 'Host interface readings are unavailable. These readings cover Orbis traffic.'}
          </p>
          <p className="monitor-processor-caption">Last 60 seconds · gaps mean missing readings.</p>
          <div className="monitor-live-chart-grid">
            <LiveMetricChart label="Download" samples={networkSamples} unit="rate" />
            <LiveMetricChart label="Upload" samples={networkSamples} index={1} unit="rate" />
          </div>
          <h3 part="section.title" id="monitor-network-history-title" className="monitor-chart-subtitle">
            Network history
          </h3>
          {historyControls}
          <p part="notice" className="monitor-resource-note">
            History records Orbis traffic, which may differ from the host interface above.
          </p>
          <div className="desktop-network-charts">
            <MetricChart history={history} field="download" label="Network download" color="var(--desktop-accent)" loading={loading} />
            <MetricChart history={history} field="upload" label="Network upload" color="var(--desktop-positive)" loading={loading} />
          </div>
        </section>
      ) : null}
      <div className="monitor-performance-live" hidden={resource !== 'gpu'}>
        <GpuReadings
          data={sensors}
          stale={sensorsDelayed}
          renderLiveChart={(gpu) => (sensors?.available ? <GpuLiveChart sampledAt={sensors.sampledAt} utilisation={gpu.utilizationPercent} /> : null)}
        />
        <section part="section" className="monitor-gpu-history" aria-labelledby="monitor-gpu-history-title">
          <h3 part="section.title" id="monitor-gpu-history-title" className="monitor-chart-subtitle">
            Recorded history
          </h3>
          <p part="notice" className="monitor-resource-note">
            GPU utilisation history is unavailable.
          </p>
        </section>
      </div>
    </div>
  );
}
