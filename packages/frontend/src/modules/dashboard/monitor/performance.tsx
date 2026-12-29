import { IconCpu } from '@tabler/icons-react';
import { useState } from 'react';
import type { HostGpu, HostSensors } from '@runtipi/common/schemas';
import { chipName } from '@/desktop/server-cards';
import { hostCpuPercent } from '@/desktop/telemetry';
import { usagePercent } from '../components/system-readings';
import { highUsage } from '../components/system-health';
import { ChartPane, RangeChoices } from './chart';
import { CoreGraphs, processors } from './processors';
import { type Board, degrees, highest, size, speed, useDeviceRecorded, useRange, whole } from './readings';
import { Shape } from './icons';
import { NetworkChart, UseChart, usedMemory } from './resource-charts';
import { Amount, Facts, GrowRows, type GrowTile, Meter, Picks, Value } from './tiles';
import { sensorTrail, sensorView } from './trails';
import { accent, quiet, Wave } from './wave';

export const resources = ['cpu', 'memory', 'network', 'storage', 'gpu'] as const;
export type Resource = (typeof resources)[number];

const gpusOf = (sensors: HostSensors | undefined) => (sensors?.available ? sensors.gpus : []);
const inside = /^(?:lo$|veth|docker|br-)/;

function Device({
  device,
  names,
  children,
  open,
}: {
  device: string;
  names: [string, string];
  open: boolean;
  children: [number | null, number | null];
}) {
  const [range, onRange] = useRange();
  const { points, view, trouble } = useDeviceRecorded(range, device);
  const [inbound, outbound] = [points('inbound'), points('outbound')];
  return (
    <>
      <span className="monitor-values">
        <Value label={names[0]}>
          <Amount text={speed(children[0])} />
        </Value>
        <Value label={names[1]} extra>
          <Amount text={speed(children[1])} />
        </Value>
      </span>
      <Wave
        key={range}
        lines={[
          { key: 'in', label: names[0], color: accent, fill: true, points: inbound },
          { key: 'out', label: names[1], color: quiet, points: outbound },
        ]}
        {...view}
        max={highest(inbound, outbound)}
      />
      {trouble && open ? <small className="monitor-pane-note">{trouble}</small> : null}
      <span className="monitor-tile-controls" inert={!open}>
        <RangeChoices range={range} onRange={onRange} />
      </span>
    </>
  );
}

const Details = ({ values }: { values: (readonly [string, string])[] }) => (
  <span className="monitor-tile-details">
    {values.map(([name, value]) => (
      <small key={name}>
        {name} <b>{value}</b>
      </small>
    ))}
  </span>
);

const linkSpeed = (mbps: number | null | undefined) => (mbps ? (mbps >= 1000 ? `${mbps / 1000} Gb/s` : `${mbps} Mb/s`) : '–');

function Processor({ board }: { board: Board }) {
  const { count, threads, clock, label } = processors(board.sample);
  return (
    <>
      <section className="monitor-box">
        <header className="monitor-box-head">
          <h3>{chipName(board.sample?.cpu.model) || 'Processor'}</h3>
          <small>{`${count} ${label.toLowerCase()}`}</small>
          {threads ? <small>{threads}</small> : null}
          {clock ? <small>{clock}</small> : null}
        </header>
        <CoreGraphs path={board.path} sample={board.sample} />
      </section>
      <section className="monitor-box" data-chart>
        <UseChart board={board} field="cpu" />
      </section>
    </>
  );
}

function Memory({ board }: { board: Board }) {
  const { used, available, total } = usedMemory(board);
  const { swapTotalBytes = null, swapFreeBytes = null } = board.sample?.memory ?? {};
  return (
    <>
      <section className="monitor-box" data-chart>
        <UseChart board={board} field="memory" />
      </section>
      <Facts
        values={[
          ['Used', size(used)],
          ['Available', size(available)],
          ['Total', size(total)],
          ['Swap', swapTotalBytes ? `${size(swapFreeBytes === null ? null : swapTotalBytes - swapFreeBytes)} of ${size(swapTotalBytes)}` : 'None'],
        ]}
      />
    </>
  );
}

function Network({ board }: { board: Board }) {
  const { network, ready } = board;
  const others = (ready?.network ?? []).filter((item) => item.interface !== network?.interface && !inside.test(item.interface));
  return (
    <>
      <section className="monitor-box" data-chart>
        <NetworkChart board={board} />
      </section>
      <Facts
        values={[
          ['Connection', network?.interface ?? '–'],
          ['Received', size(network?.receivedBytes)],
          ['Sent', size(network?.transmittedBytes)],
          ['Link', linkSpeed(network?.speedMbps)],
        ]}
      />
      {others.length ? (
        <>
          <h3 className="monitor-group">Other connections</h3>
          <GrowRows
            kind="charts"
            size={3}
            tiles={others.map(
              (item): GrowTile => ({
                key: item.interface,
                label: item.interface,
                opens: item.state !== 'down',
                children: (open) =>
                  item.state === 'down' ? (
                    <span className="monitor-values">
                      <Value label={item.interface}>
                        <span className="monitor-off">Off</span>
                      </Value>
                    </span>
                  ) : (
                    <>
                      <Device device={`network:${item.interface}`} names={[`${item.interface}, download`, 'Upload']} open={open}>
                        {[item.rxBytesPerSecond, item.txBytesPerSecond]}
                      </Device>
                      <Details
                        values={[
                          ['Received', size(item.receivedBytes)],
                          ['Sent', size(item.transmittedBytes)],
                          ['Link', linkSpeed(item.speedMbps)],
                        ]}
                      />
                    </>
                  ),
              }),
            )}
          />
        </>
      ) : null}
    </>
  );
}

function Storage({ board }: { board: Board }) {
  const places = board.ready?.filesystems.length ? board.ready.filesystems : (board.sample?.filesystems ?? []);
  const disks = board.ready?.disks ?? [];
  return (
    <>
      <h3 className="monitor-group">Space</h3>
      {places.length ? (
        <GrowRows
          kind="charts"
          size={3}
          tiles={places.map((place): GrowTile => {
            const percent = usagePercent(place.usedBytes, place.sizeBytes);
            return {
              key: `${place.mount} ${place.filesystem}`,
              label: place.mount,
              children: () => (
                <>
                  <span className="monitor-values">
                    <Value label={place.mount} high={highUsage(percent)}>
                      {whole(percent)}
                    </Value>
                  </span>
                  <Details
                    values={[
                      ['Free', size(place.availableBytes)],
                      ['Format', place.filesystem],
                      ...('readOnly' in place && place.readOnly ? [['Access', 'Read only'] as const] : []),
                    ]}
                  />
                  <span className="monitor-level">
                    <small>{`${size(place.usedBytes)} of ${size(place.sizeBytes)}`}</small>
                    <Meter percent={percent} high={highUsage(percent)} />
                  </span>
                </>
              ),
            };
          })}
        />
      ) : (
        <p className="monitor-note">{board.telemetry.isPending ? 'Reading the drives' : 'This server does not report its drives.'}</p>
      )}
      {disks.length ? (
        <>
          <h3 className="monitor-group">Activity</h3>
          <GrowRows
            kind="charts"
            size={3}
            tiles={disks.map(
              (disk): GrowTile => ({
                key: disk.device,
                label: disk.device,
                children: (open) => (
                  <>
                    <Device device={`disk:${disk.device}`} names={[`${disk.device}, read`, 'Write']} open={open}>
                      {[disk.readBytesPerSecond, disk.writeBytesPerSecond]}
                    </Device>
                    <Details
                      values={[
                        ['Active', whole(disk.busyPercent)],
                        ['Waiting', disk.inFlight === null ? '–' : String(disk.inFlight)],
                      ]}
                    />
                  </>
                ),
              }),
            )}
          />
        </>
      ) : null}
    </>
  );
}

export function gpuHeat(sensors: HostSensors | undefined) {
  if (!sensors?.available) return null;
  const known = sensors.temperatures.filter(
    ({ chip, label, celsius }) => celsius !== null && /amdgpu|nouveau|nvidia|radeon/i.test(`${chip} ${label}`),
  );
  return known.sort((left, right) => (right.celsius ?? 0) - (left.celsius ?? 0))[0] ?? null;
}

function Graphics({ board, gpus }: { board: Board; gpus: HostGpu[] }) {
  const { data } = board.sensors;
  const heat = gpuHeat(data);
  return gpus.map((gpu) => {
    const points = sensorTrail(board.sensorPath, data, gpu.id);
    return (
      <div key={gpu.id} className="monitor-stack">
        <section className="monitor-box" data-chart>
          <ChartPane
            id={gpu.id}
            label={gpu.label}
            series={[
              {
                key: 'gpu',
                label: gpus.length > 1 ? gpu.label : 'Graphics',
                color: accent,
                fill: true,
                points,
                text: whole,
                now: gpu.utilizationPercent,
              },
            ]}
            view={sensorView(points)}
            max={100}
            empty={gpu.note ?? 'The driver does not report how busy it is'}
            trouble={points.length === 1 ? 'The line starts with the next reading' : null}
          />
        </section>
        <Facts
          values={[
            ['Model', gpu.label],
            ['Memory used', size(gpu.memoryUsedBytes)],
            ['Memory', size(gpu.memoryTotalBytes)],
            heat && gpus.length === 1 ? ['Temperature', degrees(heat.celsius)] : ['Driver', gpu.driver ?? '–'],
          ]}
        />
      </div>
    );
  });
}

export function Performance({ board, resource, onResource }: { board: Board; resource: Resource; onResource: (resource: Resource) => void }) {
  const { sample, network, ready, sensors } = board;
  const gpus = gpusOf(sensors.data);
  // A server without a graphics chip still opens on something.
  const shown = resource === 'gpu' && !gpus.length && !sensors.isPending ? 'cpu' : resource;
  const memory = usedMemory(board);
  const memoryUse = usagePercent(memory.used, memory.total);
  const main = (ready?.filesystems.length ? ready.filesystems : sample?.filesystems)?.find(({ mount }) => mount === '/') ?? sample?.filesystems[0];
  const space = usagePercent(main?.usedBytes ?? null, main?.sizeBytes ?? null);
  const cpu = hostCpuPercent(sample?.cpu);
  const [first] = useState(shown);
  return (
    <>
      <Picks label="What to watch" value={shown} onChange={(key) => onResource(key as Resource)}>
        {[
          { key: 'cpu', name: 'CPU', detail: whole(cpu), alarm: highUsage(cpu), icon: <IconCpu size={26} stroke={1.5} aria-hidden="true" /> },
          { key: 'memory', name: 'Memory', detail: whole(memoryUse), alarm: highUsage(memoryUse), icon: <Shape name="memory" /> },
          { key: 'network', name: 'Network', detail: speed(network?.rxBytesPerSecond), icon: <Shape name="network" /> },
          { key: 'storage', name: 'Storage', detail: whole(space), alarm: highUsage(space), icon: <Shape name="drive" /> },
          ...(gpus.length || shown === 'gpu'
            ? [{ key: 'gpu', name: 'Graphics', detail: whole(gpus[0]?.utilizationPercent), icon: <Shape name="graphics" /> }]
            : []),
        ]}
      </Picks>
      <div key={shown} className="monitor-stack" data-enters={shown !== first || undefined}>
        {shown === 'cpu' ? (
          <Processor board={board} />
        ) : shown === 'memory' ? (
          <Memory board={board} />
        ) : shown === 'network' ? (
          <Network board={board} />
        ) : shown === 'storage' ? (
          <Storage board={board} />
        ) : (
          <Graphics board={board} gpus={gpus} />
        )}
      </div>
    </>
  );
}
