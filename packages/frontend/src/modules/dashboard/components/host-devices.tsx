import { useReadingRetry } from './use-reading-retry';
import { readJson } from '@/lib/dashboard-json';
import { pairedHomeSchedule, readingSchedule } from '@/desktop/telemetry';
import { createSearchMatcher } from '@runtipi/common/search';
import { useServerPath } from '@/desktop/cluster-data';
import { useQuery } from '@tanstack/react-query';
import { Fragment, memo, useRef, useState } from 'react';
import type { HostTelemetry } from '@runtipi/common/schemas';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useConnectionStore } from '@/stores/connection-store';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import type { OpenDeviceHistory } from './host-device-history';
import { useNetworkWarmup } from './network-rate-warmup';
import './host-devices.css';

function bytes(value: number | null) {
  if (value === null) return 'Unavailable';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const index = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024))));
  const amount = value / 1024 ** index;
  return `${amount.toFixed(index && amount < 10 ? 1 : 0)} ${units[index]}`;
}
const rate = (value: number | null) => (value === null ? 'Unavailable' : `${bytes(value)}/s`);

function HistoryButton({ kind, name, onHistory }: { kind: 'network' | 'disk'; name: string; onHistory: OpenDeviceHistory }) {
  return (
    <button
      part="button"
      type="button"
      className="btn btn-secondary host-device-history-action"
      onClick={(event) => onHistory({ kind, name }, event.currentTarget)}
      aria-label={`View history for ${name}`}
    >
      View history
    </button>
  );
}

function Facts({ values }: { values: [string, string][] }) {
  return (
    <dl part="facts" className="host-device-facts">
      {values.map(([label, value]) => (
        <div key={label}>
          <dt part="facts.name">{label}</dt>
          <dd part="facts.value">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function NetworkFacts({ item, visible }: { item: Extract<HostTelemetry, { available: true }>['network'][number]; visible: boolean }) {
  const measuring = useNetworkWarmup(item, visible);
  return (
    <div className="host-device-network-readings">
      <Facts
        values={[
          ['Download', measuring ? 'Measuring…' : rate(item.rxBytesPerSecond)],
          ['Upload', measuring ? 'Measuring…' : rate(item.txBytesPerSecond)],
        ]}
      />
      <details part="section" className="host-device-network-more">
        <summary part="section.title">Additional network readings</summary>
        <Facts
          values={[
            ['Received', bytes(item.receivedBytes)],
            ['Sent', bytes(item.transmittedBytes)],
            ...(item.speedMbps === null ? [] : [['Link speed', `${item.speedMbps.toLocaleString()} Mb/s`] as [string, string]]),
          ]}
        />
      </details>
    </div>
  );
}

function Coverage({ omitted, unavailable }: { omitted: number; unavailable: boolean }) {
  return omitted || unavailable ? (
    <p part="notice" className="host-device-coverage">
      {unavailable ? 'Some readings are unavailable. ' : ''}
      {omitted ? `${omitted} additional ${omitted === 1 ? 'item is' : 'items are'} not shown.` : ''}
    </p>
  ) : null;
}

function MountPath({ mount }: { mount: string }) {
  const segments = mount.match(/[^/]+\/?|\/+/g) ?? [mount];
  if (segments.length > 1 && /^\/+$/.test(segments[0] ?? '')) segments.splice(0, 2, `${segments[0]}${segments[1]}`);
  if (segments.length > 32) segments.splice(31, segments.length - 31, segments.slice(31).join(''));
  let offset = 0;
  return (
    <h4 part="card.title" className="host-device-identifier host-device-mount">
      {segments.map((segment) => {
        offset += segment.length;
        return (
          <Fragment key={offset}>
            <span className="host-device-segment">{segment}</span>
            <wbr />
          </Fragment>
        );
      })}
    </h4>
  );
}

export function useHostReadings(active = true, home = false) {
  const visible = useWindowVisible();
  const streamFresh = useConnectionStore((state) => state.hostTelemetryFresh);
  const path = useServerPath()('/api/system/host-telemetry');
  const isLocal = path === '/api/system/host-telemetry';
  return useQuery<HostTelemetry>({
    queryKey: ['host-telemetry', path],
    queryFn: ({ signal }) => readJson(path, signal, 'Unable to read host devices'),
    enabled: visible && active,
    ...readingSchedule(isLocal && streamFresh),
    ...(home && !isLocal ? pairedHomeSchedule : {}),
  });
}

export const HostDevices = memo(function HostDevices({ onHistory }: { onHistory: OpenDeviceHistory }) {
  const query = useHostReadings();
  const visible = useWindowVisible();
  const data = query.data;
  const ready = data?.available ? data : null;
  const stale = query.isError || ready?.stale;
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState<'all' | 'filesystems' | 'network' | 'disks'>('all');
  const term = search.trim();
  const match = createSearchMatcher(search);
  const filesystems = ready?.filesystems.filter((disk) => match(disk.mount, disk.filesystem) > 0) ?? [];
  const network = ready?.network.filter((item) => match(item.interface) > 0) ?? [];
  const disks = ready?.disks.filter((disk) => match(disk.device) > 0) ?? [];
  const matching =
    (kind === 'all' || kind === 'filesystems' ? filesystems.length : 0) +
    (kind === 'all' || kind === 'network' ? network.length : 0) +
    (kind === 'all' || kind === 'disks' ? disks.length : 0);
  const returned = ready ? (kind === 'all' ? ready.filesystems.length + ready.network.length + ready.disks.length : ready[kind].length) : 0;
  const heading = useRef<HTMLHeadingElement>(null);
  const retry = useReadingRetry(query, Boolean(ready), heading);
  return (
    <section part="section" className="desktop-host-devices" aria-labelledby="host-devices-title">
      <header className="host-devices-heading">
        <h2 part="section.title" id="host-devices-title" ref={heading} tabIndex={-1}>
          Host devices
        </h2>
        <span part="status" className="host-devices-state" data-stale={Boolean(stale)}>
          {ready ? (stale ? 'Readings delayed' : 'Network and disk activity · every second') : 'Storage, interfaces and disk activity'}
        </span>
      </header>
      {query.isPending ? (
        <output part="status" data-status="busy">
          Loading host devices…
        </output>
      ) : null}
      {query.isError || data?.available === false ? (
        <div part="notice" data-level={query.isError ? 'error' : 'warning'} className="host-devices-notice" role={query.isError ? 'alert' : 'status'}>
          <p part="notice.text">
            {query.isError ? 'Host readings could not be refreshed. Previous values may be stale.' : data?.available === false ? data.reason : ''}
          </p>
          {retry}
        </div>
      ) : null}
      {ready ? (
        <>
          {stale ? (
            <output part="notice" data-level="warning" className="host-devices-stale">
              Last host sample: <time dateTime={ready.sampledAt}>{new Date(ready.sampledAt).toLocaleString()}</time>. Values may be stale.
            </output>
          ) : null}
          <div className="host-device-controls">
            <input
              part="field"
              type="search"
              className="form-control"
              aria-label="Find a device"
              placeholder="Find a device"
              value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
            />
            <Select
              value={kind}
              onValueChange={(value) => {
                if (value === 'all' || value === 'filesystems' || value === 'network' || value === 'disks') setKind(value);
              }}
            >
              <SelectTrigger fitContent className="host-device-select" aria-label="Device type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All devices</SelectItem>
                <SelectItem value="filesystems">Filesystems</SelectItem>
                <SelectItem value="network">Network interfaces</SelectItem>
                <SelectItem value="disks">Disks</SelectItem>
              </SelectContent>
            </Select>
            <span className="host-device-count">
              {matching} of {returned} returned devices
            </span>
          </div>
          {term && !matching ? (
            <p part="empty" className="host-device-empty">
              No matching devices. Try another name or device type.
            </p>
          ) : null}
          <div className="host-device-sections">
            {(kind === 'all' || kind === 'filesystems') && (!term || filesystems.length > 0) ? (
              <section part="section" aria-labelledby="host-storage-title">
                <h3 part="section.title" id="host-storage-title">
                  Mounted filesystems <span>({filesystems.length})</span>
                </h3>
                <div className="host-device-list">
                  {filesystems.map((disk) => {
                    const used = disk.sizeBytes ? (disk.usedBytes / disk.sizeBytes) * 100 : null;
                    return (
                      <article part="card" className="host-device" data-kind="filesystem" key={disk.mount}>
                        <div className="host-device-identity">
                          <MountPath mount={disk.mount} />
                          <p className="host-device-kind">
                            {disk.filesystem}
                            {disk.readOnly ? ' · Read only' : ''}
                          </p>
                        </div>
                        <Facts
                          values={[
                            ['Used', bytes(disk.usedBytes)],
                            ['Capacity', bytes(disk.sizeBytes)],
                            ['Available', bytes(disk.availableBytes)],
                          ]}
                        />
                        {used !== null ? (
                          <div part="meter" className="workspace-meter" aria-hidden="true">
                            <span part="meter.bar" style={{ width: `${Math.min(100, Math.max(0, used))}%` }} />
                          </div>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
                {ready.filesystems.length ? null : <p part="empty">No mounted filesystem readings available.</p>}
                <Coverage omitted={ready.omitted.filesystems} unavailable={ready.unavailable.includes('filesystems')} />
              </section>
            ) : null}
            {(kind === 'all' || kind === 'network') && (!term || network.length > 0) ? (
              <section part="section" aria-labelledby="host-network-title">
                <h3 part="section.title" id="host-network-title">
                  Network interfaces <span>({network.length})</span>
                </h3>
                <div className="host-device-list">
                  {network.map((item) => (
                    <article part="card" className="host-device" data-kind="network" key={`${item.interface}:${item.historyId ?? ''}`}>
                      <div className="host-device-identity">
                        <div className="host-device-heading">
                          <h4 part="card.title" className="host-device-identifier">
                            {item.interface}
                          </h4>
                          <span
                            part="status"
                            {...(item.state === 'up' ? { 'data-level': 'success' } : item.state === 'down' ? { 'data-level': 'error' } : undefined)}
                            className="host-device-link"
                            data-state={item.state}
                          >
                            <span part="status.label" className="orbis-control-label">
                              {item.state === 'up' ? 'Link up' : item.state === 'down' ? 'Link down' : 'Link unknown'}
                            </span>
                          </span>
                        </div>
                      </div>
                      <NetworkFacts item={item} visible={visible} />
                      <HistoryButton kind="network" name={item.interface} onHistory={onHistory} />
                    </article>
                  ))}
                </div>
                {ready.network.length ? null : <p part="empty">No network interface readings available.</p>}
                <Coverage omitted={ready.omitted.network} unavailable={ready.unavailable.includes('network')} />
              </section>
            ) : null}
            {(kind === 'all' || kind === 'disks') && (!term || disks.length > 0) ? (
              <section part="section" aria-labelledby="host-disk-activity-title">
                <h3 part="section.title" id="host-disk-activity-title">
                  Disk activity <span>({disks.length})</span>
                </h3>
                <div className="host-device-list">
                  {disks.map((disk) => (
                    <article part="card" className="host-device" data-kind="disk" key={disk.device}>
                      <div className="host-device-identity">
                        <h4 part="card.title" className="host-device-identifier">
                          {disk.device}
                        </h4>
                      </div>
                      <Facts
                        values={[
                          ['Read', rate(disk.readBytesPerSecond)],
                          ['Write', rate(disk.writeBytesPerSecond)],
                          ['Active time', disk.busyPercent === null ? 'Unavailable' : `${disk.busyPercent.toFixed(1)}%`],
                          ['In progress', disk.inFlight === null ? 'Unavailable' : disk.inFlight.toLocaleString()],
                        ]}
                      />
                      <HistoryButton kind="disk" name={disk.device} onHistory={onHistory} />
                    </article>
                  ))}
                </div>
                {ready.disks.length ? null : <p part="empty">No disk activity readings available.</p>}
                <p className="host-device-footnote">
                  Rates need two recent samples. Partitions are excluded; layered devices can share the same I/O.
                </p>
                <Coverage omitted={ready.omitted.disks} unavailable={ready.unavailable.includes('disks')} />
              </section>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
});
