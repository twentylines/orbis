import type { ReactNode } from 'react';
import type { HostGpu, HostSensors } from '@runtipi/common/schemas';
import { IconDeviceDesktopAnalytics } from '@tabler/icons-react';
import { Link } from 'react-router';
import { gpuDriver, gpuFacts } from './gpu';
import './gpu-readings.css';
import { usagePercent } from './system-readings';

export function GpuReadings({
  data,
  stale = false,
  compact = false,
  renderLiveChart,
}: {
  data?: HostSensors;
  stale?: boolean;
  compact?: boolean;
  renderLiveChart?: (gpu: HostGpu) => ReactNode;
}) {
  const gpus = data?.available ? data.gpus : [];
  if (compact && !gpus.length) return null;
  return (
    <section part="section" className={compact ? 'workspace-gpus' : 'monitor-gpus'} aria-label="GPU utilisation">
      {compact ? (
        <Link part="section.title" className="workspace-gpu-heading" to="/monitor?section=performance&metric=gpu">
          <IconDeviceDesktopAnalytics size={17} aria-hidden="true" /> <span className="orbis-control-label">GPU</span>
        </Link>
      ) : (
        <header className="monitor-resource-heading">
          <div>
            <h2 part="section.title">GPU</h2>
            <p>Graphics processors reported by this host</p>
          </div>
          <span part="status" className="monitor-sample-label">
            {stale
              ? 'Last reported readings'
              : data?.available
                ? 'Hardware sample · every 10 seconds'
                : data
                  ? 'Hardware readings unavailable'
                  : 'Reading hardware…'}
          </span>
        </header>
      )}
      {renderLiveChart && gpus.some((gpu) => gpu.utilizationPercent !== null) ? (
        <p className="monitor-processor-caption">Last 60 seconds · one GPU sample every 10 seconds. Gaps mean missing readings.</p>
      ) : null}
      {stale ? (
        <p part="notice" data-level="warning" className="monitor-resource-note">
          Readings delayed. Values below are from the last hardware sample.
        </p>
      ) : null}
      <div className="monitor-gpu-grid">
        {gpus.map((gpu, index) => {
          const utilisation = gpu.utilizationPercent;
          const reported = utilisation !== null && Number.isFinite(utilisation) && utilisation >= 0 && utilisation <= 100;
          const memory = usagePercent(gpu.memoryUsedBytes, gpu.memoryTotalBytes);
          const facts = compact
            ? []
            : [...(gpu.videoPercent == null ? [] : [['Video', `${gpu.videoPercent.toFixed(1)}%`] as const]), ...gpuFacts(gpu)];
          return (
            <article part="card" className="monitor-gpu-card" key={gpu.id}>
              <header>
                <span className="monitor-resource-eyebrow">GPU {index + 1}</span>
                <h3 part="card.title">{gpu.label}</h3>
                {compact ? null : <p>{gpuDriver(gpu) ?? 'Driver not reported'}</p>}
              </header>
              {reported || facts.length ? (
                <dl part="facts" className="monitor-resource-facts">
                  {reported ? (
                    <div>
                      <dt part="facts.name">Utilisation</dt>
                      <dd part="facts.value">{utilisation.toFixed(1)}%</dd>
                    </div>
                  ) : null}
                  {facts.map(([name, value]) => (
                    <div key={name}>
                      <dt part="facts.name">{name}</dt>
                      <dd part="facts.value">{value}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {!compact && gpu.note ? (
                <p part="notice" className="monitor-resource-note">
                  {gpu.note}
                </p>
              ) : null}
              {renderLiveChart?.(gpu)}
              {reported && !renderLiveChart ? (
                <meter part="meter" min={0} max={100} value={utilisation} aria-label={`${gpu.label} utilisation`} />
              ) : null}
              {!compact && memory !== null ? (
                <div part="meter" className="workspace-meter" aria-hidden="true">
                  <span part="meter.bar" style={{ width: `${memory}%` }} />
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
      {gpus.length ? (
        compact ? null : (
          <p className="monitor-resource-note">Utilisation and GPU memory are shown when the driver reports them.</p>
        )
      ) : (
        <p part="empty" className="monitor-resource-empty">
          {data ? (data.available ? 'No graphics processors are reported by this host.' : data.reason) : 'Reading GPU hardware…'}
        </p>
      )}
    </section>
  );
}
