import type { CSSProperties } from 'react';
import { IconCpu } from '@tabler/icons-react';
import type { HostGpu, HostMemoryHardware, HostSensors } from '@runtipi/common/schemas';
import { chipName } from '@/desktop/server-cards';
import { hostCpuPercent } from '@/desktop/telemetry';
import { gpuDriver, gpuFacts } from '../components/gpu';
import {
  diskFacts,
  liveProcessorFacts,
  memoryFacts,
  memorySpeed,
  memoryTitle,
  networkFacts,
  processorFacts,
  slotName,
  usedSlots,
} from '../components/hardware-facts';
import { usagePercent } from '../components/system-readings';
import { highUsage } from '../components/system-health';
import { ChartPane, RangeChoices } from './chart';
import { CoreGraphs, processors } from './processors';
import { type Board, highest, size, speed, useDeviceRecorded, useRange, whole } from './readings';
import { Shape } from './icons';
import { NetworkChart, UseChart, usedMemory } from './resource-charts';
import { Amount, Facts, GrowRows, type GrowTile, Meter, Picks, Value } from './tiles';
import { sensorTrail, sensorView, videoOf } from './trails';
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
      <Facts values={liveProcessorFacts(board.ready?.load)} />
      <About values={processorFacts(board.ready?.hardware)} />
    </>
  );
}

/** What stays the same as long as the server runs. */
const About = ({ values }: { values: (readonly [string, string])[] }) =>
  values.length ? (
    <section className="monitor-box monitor-about">
      <Facts values={values} />
    </section>
  ) : null;

/** The slots of the server with what is in them. */
function Slots({ memory }: { memory: HostMemoryHardware }) {
  const { modules, form, slots } = memory;
  const speed = memorySpeed(memory);
  return (
    <>
      <header className="monitor-box-head">
        <h3>{memoryTitle(memory)}</h3>
        {speed ? <small>{speed}</small> : null}
        {form ? <small>{form}</small> : null}
        {slots ? <small>{`${usedSlots(memory)} of ${slots} slots used`}</small> : null}
      </header>
      {modules.length ? (
        <ul className="monitor-slots" style={{ '--slots': modules.length > 4 ? Math.ceil(modules.length / 2) : modules.length } as CSSProperties}>
          {modules.map((module, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: A slot is its place.
            <li key={index} data-empty={!module.sizeBytes || undefined}>
              <small>{slotName(module, index, modules)}</small>
              <b>{module.sizeBytes ? size(module.sizeBytes).replace('.0 ', ' ') : 'Empty'}</b>
              <small>{[module.maker, module.part].filter(Boolean).join(' ')}</small>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function Memory({ board }: { board: Board }) {
  const { used, available, total } = usedMemory(board);
  const { swapTotalBytes = null, swapFreeBytes = null } = board.sample?.memory ?? {};
  const { load, hardware } = board.ready ?? {};
  const memory = hardware?.memory;
  const more = memoryFacts(hardware, load, total);
  return (
    <>
      <section className="monitor-box" data-chart>
        <UseChart board={board} field="memory" />
      </section>
      <Facts
        values={[
          ['Used', size(used)],
          ['Available', size(available)],
          load ? ['Cached', size(load.cachedBytes)] : ['Total', size(total)],
          ['Swap', swapTotalBytes ? `${size(swapFreeBytes === null ? null : swapTotalBytes - swapFreeBytes)} of ${size(swapTotalBytes)}` : 'None'],
        ]}
      />
      {memory || (load && more.length) ? (
        <section className="monitor-box monitor-about">
          {memory ? <Slots memory={memory} /> : null}
          <Facts values={more} />
        </section>
      ) : null}
    </>
  );
}

function Network({ board }: { board: Board }) {
  const { network, ready } = board;
  const own = ready?.network.find((item) => item.interface === network?.interface);
  const facts = own ? networkFacts(own) : [];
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
      {own?.adapter || facts.length ? (
        <section className="monitor-box monitor-about">
          {own?.adapter ? (
            <header className="monitor-box-head">
              <h3>{own.adapter}</h3>
              {own.kind ? <small>{own.kind}</small> : null}
            </header>
          ) : null}
          <Facts values={facts} />
        </section>
      ) : null}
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
                          ...networkFacts(item).slice(0, 1),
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
      {disks.length ? (
        <>
          <h3 className="monitor-group">Activity</h3>
          <GrowRows
            kind="charts"
            size={3}
            tiles={disks.map(
              (disk): GrowTile => ({
                key: disk.device,
                label: disk.name ?? disk.device,
                children: (open) => (
                  <>
                    <Device device={`disk:${disk.device}`} names={[`${disk.name ?? disk.device}, read`, 'Write']} open={open}>
                      {[disk.readBytesPerSecond, disk.writeBytesPerSecond]}
                    </Device>
                    <Details
                      values={[
                        ['Active', whole(disk.busyPercent)],
                        ['Waiting', disk.inFlight === null ? '–' : String(disk.inFlight)],
                        ...diskFacts(disk),
                      ]}
                    />
                  </>
                ),
              }),
            )}
          />
        </>
      ) : null}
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
    </>
  );
}

function Graphics({ board, gpus }: { board: Board; gpus: HostGpu[] }) {
  const { data } = board.sensors;
  return gpus.map((gpu) => {
    const use = sensorTrail(board.sensorPath, data, gpu.id);
    const facts = gpuFacts(gpu);
    const video = gpu.videoPercent == null ? [] : sensorTrail(board.sensorPath, data, videoOf(gpu.id));
    const note = gpu.utilizationPercent === null ? (gpu.note ?? 'The driver does not report how busy it is.') : null;
    return (
      <div key={gpu.id} className="monitor-stack">
        <section className="monitor-box monitor-gpu">
          <header className="monitor-box-head">
            <h3>{gpu.label}</h3>
            {gpu.kind === 'integrated' ? <small>Inside the processor</small> : null}
            {gpu.driver ? <small>{gpuDriver(gpu)}</small> : null}
            {gpu.note && !note ? <small>{gpu.note.replace(/\.$/, '')}</small> : null}
          </header>
          {note ? (
            <p className="monitor-box-note">{note}</p>
          ) : (
            <div className="monitor-gpu-chart">
              <ChartPane
                id={gpu.id}
                label={gpu.label}
                series={[
                  { key: 'gpu', label: 'In use', color: accent, fill: true, points: use, text: whole, now: gpu.utilizationPercent },
                  ...(video.length ? [{ key: 'video', label: 'Video', color: quiet, points: video, text: whole, now: gpu.videoPercent }] : []),
                ]}
                view={sensorView(use)}
                max={100}
                trouble={use.length === 1 ? 'First reading' : null}
              />
            </div>
          )}
        </section>
        {facts.length ? <Facts values={facts} /> : null}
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
  const uses = gpus.flatMap(({ utilizationPercent }) => utilizationPercent ?? []);
  const busiest = uses.length ? Math.max(...uses) : null;
  return (
    <>
      <Picks label="What to watch" value={shown} onChange={(key) => onResource(key as Resource)}>
        {[
          { key: 'cpu', name: 'CPU', detail: whole(cpu), alarm: highUsage(cpu), icon: <IconCpu size={26} stroke={1.5} aria-hidden="true" /> },
          { key: 'memory', name: 'Memory', detail: whole(memoryUse), alarm: highUsage(memoryUse), icon: <Shape name="memory" /> },
          { key: 'network', name: 'Network', detail: speed(network?.rxBytesPerSecond), icon: <Shape name="network" /> },
          { key: 'storage', name: 'Storage', detail: whole(space), alarm: highUsage(space), icon: <Shape name="drive" /> },
          ...(gpus.length || shown === 'gpu' ? [{ key: 'gpu', name: 'Graphics', detail: whole(busiest), icon: <Shape name="graphics" /> }] : []),
        ]}
      </Picks>
      <div key={shown} className="monitor-stack">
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
