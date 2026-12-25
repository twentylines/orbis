import { useReadingRetry } from './use-reading-retry';
import { useServerPath } from '@/desktop/cluster-data';
import { useQuery } from '@tanstack/react-query';
import { DisclosureIndicator } from '@/components/ui/DisclosureIndicator/DisclosureIndicator';
import type { HostGpu, HostSensorStatus } from '@runtipi/common/schemas';
import { memo, useRef } from 'react';
import { useWindowVisible } from '@/desktop/window-visibility';
import { formatBytes } from '@/lib/format-bytes';
import './host-sensors.css';
import { sensorOptions } from './use-system-health';
import { highTemperature, temperatureLimit } from './system-health';

const sensorState: Record<HostSensorStatus, string> = {
  available: '',
  fault: 'Sensor fault',
  disabled: 'Disabled',
  unavailable: 'Unavailable',
};
const temperature = (value: number) => `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} °C`;

function SensorCoverage({ omitted, unavailable }: { omitted: number; unavailable: boolean }) {
  return omitted || unavailable ? (
    <p part="notice" className="host-sensor-coverage">
      {unavailable ? 'Some readings could not be read. ' : ''}
      {omitted ? `${omitted.toLocaleString()} additional ${omitted === 1 ? 'item is' : 'items are'} not shown.` : ''}
    </p>
  ) : null;
}

function GpuFacts({ gpu }: { gpu: HostGpu }) {
  const facts = [
    ['Activity', gpu.utilizationPercent, (value: number) => `${value.toFixed(1)}%`],
    ['VRAM used', gpu.memoryUsedBytes, formatBytes],
    ['VRAM capacity', gpu.memoryTotalBytes, formatBytes],
  ] as const;
  const known = facts.flatMap(([label, value, show]) => (value === null ? [] : [{ label, text: show(value) }]));
  return known.length ? (
    <dl part="facts" className="host-gpu-facts">
      {known.map(({ label, text }) => (
        <div key={label}>
          <dt part="facts.name">{label}</dt>
          <dd part="facts.value">{text}</dd>
        </div>
      ))}
    </dl>
  ) : null;
}

export const HostSensorsView = memo(function HostSensorsView() {
  const visible = useWindowVisible();
  const path = useServerPath()('/api/system/host-sensors');
  const query = useQuery(sensorOptions(visible, path));
  const data = query.data;
  const ready = data?.available ? data : null;
  const stale = query.isError || Boolean(ready?.stale);
  const heading = useRef<HTMLHeadingElement>(null);
  const retry = useReadingRetry(query, Boolean(ready), heading);

  return (
    <section part="section" className="host-sensors" id="sensors" aria-labelledby="host-sensors-title">
      <header className="host-sensors-heading">
        <h2 part="section.title" id="host-sensors-title" tabIndex={-1} ref={heading}>
          Hardware sensors
        </h2>
        <span part="status" className="host-sensors-state" data-stale={stale}>
          {ready ? (stale ? 'Readings delayed' : 'Updates every 30 seconds') : 'Temperatures, fans and GPUs'}
        </span>
      </header>
      {query.isPending ? (
        <output part="status" data-status="busy">
          Loading hardware readings…
        </output>
      ) : null}
      {query.isError || data?.available === false ? (
        <div part="notice" data-level={query.isError ? 'error' : 'warning'} className="host-sensors-notice" role={query.isError ? 'alert' : 'status'}>
          <p part="notice.text">{query.isError ? 'Hardware readings could not be refreshed.' : data?.available === false ? data.reason : ''}</p>
          {retry}
        </div>
      ) : null}
      {ready ? (
        <>
          {stale ? (
            <output part="notice" data-level="warning" className="host-sensors-stale">
              Last hardware sample: <time dateTime={ready.sampledAt}>{new Date(ready.sampledAt).toLocaleString()}</time>. Values may be stale.
            </output>
          ) : null}
          {ready.limited || ready.unreadable > 0 ? (
            <p part="notice" className="host-sensor-coverage">
              {ready.limited ? 'The hardware scan reached its limit; some readings may be missing. ' : ''}
              {ready.unreadable
                ? `${ready.unreadable.toLocaleString()} hardware ${ready.unreadable === 1 ? 'attribute' : 'attributes'} could not be read.`
                : ''}
            </p>
          ) : null}
          {!ready.temperatures.length &&
          !ready.fans.length &&
          !ready.gpus.length &&
          !ready.unavailable.length &&
          !ready.limited &&
          !ready.unreadable &&
          !Object.values(ready.omitted).some(Boolean) ? (
            <p part="empty" className="host-sensors-empty">
              This host exposes no temperature sensors, fans or GPUs.
            </p>
          ) : (
            <div className="host-sensor-groups">
              <section part="section" aria-labelledby="host-temperatures-title">
                <h3 part="section.title" id="host-temperatures-title">
                  Temperatures
                </h3>
                <div className="host-sensor-list">
                  {ready.temperatures.map((sensor) => {
                    const critical = highTemperature(sensor);
                    const limit = temperatureLimit(sensor);
                    return (
                      <article part="card" className="host-sensor-card" key={sensor.id} data-sensor-id={sensor.id}>
                        <h4 part="card.title">{sensor.label}</h4>
                        <p className="host-sensor-chip">{sensor.chip}</p>
                        <strong
                          part="status"
                          {...(critical || sensor.status === 'fault' ? { 'data-level': 'error' } : undefined)}
                          className="host-sensor-reading"
                          data-status={sensor.status}
                          data-warning={critical || sensor.status === 'fault'}
                        >
                          {sensor.celsius === null ? sensorState[sensor.status] || 'Unavailable' : temperature(sensor.celsius)}
                        </strong>
                        {limit !== null ? (
                          <p className="host-sensor-threshold">
                            {sensor.criticalCelsius !== null ? 'Critical' : 'High'} threshold {temperature(limit)}
                            {critical ? ' · Reached' : ''}
                          </p>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
                {ready.temperatures.length ? null : (
                  <p part="empty" className="host-sensor-empty">
                    No temperature readings returned.
                  </p>
                )}
                <SensorCoverage omitted={ready.omitted.temperatures} unavailable={ready.unavailable.includes('temperatures')} />
              </section>
              <section part="section" aria-labelledby="host-fans-title">
                <h3 part="section.title" id="host-fans-title">
                  Fans
                </h3>
                <div className="host-sensor-list">
                  {ready.fans.map((sensor) => (
                    <article part="card" className="host-sensor-card" key={sensor.id} data-sensor-id={sensor.id}>
                      <h4 part="card.title">{sensor.label}</h4>
                      <p className="host-sensor-chip">{sensor.chip}</p>
                      <strong
                        part="status"
                        {...(sensor.status === 'fault' ? { 'data-level': 'error' } : undefined)}
                        className="host-sensor-reading"
                        data-status={sensor.status}
                        data-warning={sensor.status === 'fault'}
                      >
                        {sensor.rpm === null ? sensorState[sensor.status] || 'Unavailable' : `${sensor.rpm.toLocaleString()} RPM`}
                      </strong>
                    </article>
                  ))}
                </div>
                {ready.fans.length ? null : (
                  <p part="empty" className="host-sensor-empty">
                    No fan readings returned.
                  </p>
                )}
                <SensorCoverage omitted={ready.omitted.fans} unavailable={ready.unavailable.includes('fans')} />
              </section>
              <section part="section" aria-labelledby="host-gpus-title">
                <h3 part="section.title" id="host-gpus-title">
                  GPUs
                </h3>
                <div className="host-sensor-list">
                  {ready.gpus.map((gpu) => (
                    <article part="card" className="host-sensor-card" key={gpu.id} data-sensor-id={gpu.id}>
                      <h4 part="card.title">{gpu.label}</h4>
                      <p className="host-sensor-chip" data-fallback={!gpu.vendor && !gpu.driver}>
                        {[gpu.vendor, gpu.driver].filter(Boolean).join(' · ') || 'Driver not reported'}
                      </p>
                      <GpuFacts gpu={gpu} />
                      {gpu.note ? (
                        <p part="notice" className="host-sensor-threshold">
                          {gpu.note}
                        </p>
                      ) : null}
                    </article>
                  ))}
                </div>
                {ready.gpus.length ? null : (
                  <p part="empty" className="host-sensor-empty">
                    No GPUs reported.
                  </p>
                )}
                <SensorCoverage omitted={ready.omitted.gpus} unavailable={ready.unavailable.includes('gpus')} />
              </section>
            </div>
          )}
        </>
      ) : null}
      <details part="section" className="host-sensors-about">
        <summary part="section.title">
          <DisclosureIndicator size={16} />
          <span>About these readings</span>
        </summary>
        <p>Readings come from sensors exposed by the Linux kernel. Virtual machines and some hardware drivers may not provide them.</p>
        <p>
          GPU activity and memory come from the driver. For NVIDIA cards Orbis asks nvidia-smi. For Intel graphics, activity is the share of time in
          which the graphics were not idle. A card shows only what its driver reports.
        </p>
        <p>These are current readings, without recorded sensor history. Fan speed is read only; Orbis does not change fan or temperature settings.</p>
      </details>
    </section>
  );
});
