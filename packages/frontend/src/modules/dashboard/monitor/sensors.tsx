import type { HostFan, HostSensors, HostTemperature } from '@runtipi/common/schemas';
import { usagePercent } from '../components/system-readings';
import { gpuMemory, shortGpu } from '../components/gpu';
import { temperatureLimit } from '../components/system-health';
import { type Board, degrees, limitOf, size, warm, whole } from './readings';
import { Shape } from './icons';
import { Amount, GrowRows, type GrowTile, Meter, Value } from './tiles';
import { sensorTrail, sensorView } from './trails';
import { accent, alarm, Wave } from './wave';

const chips: [RegExp, string][] = [
  [/iwl|ath\d|mt7|rtw|wifi|phy\d/i, 'Wi-Fi card'],
  [/nvme|drivetemp/i, 'Drive'],
  [/amdgpu|nouveau|nvidia|radeon/i, 'Graphics'],
  [/pch/i, 'Chipset'],
  [/acpitz|thinkpad|dell|asus|nct\d|it87/i, 'Board'],
  [/spd|jc42/i, 'Memory'],
  [/r8169|igc|igb|e1000|enp|eth/i, 'Network card'],
  [/coretemp|k10temp|zenpower|cpu/i, 'CPU'],
];
const gpuSensor = (card: string, label: string) =>
  /^(?:gpu|edge|sensor|(?:temp|temperature ?)\d*)$/i.test(label) || !label
    ? card
    : `${card}, ${/^junction|hot ?spot/i.test(label) ? 'hottest spot' : /^mem|vram/i.test(label) ? 'memory' : /^fan/i.test(label) ? 'fan' : label}`;
/** Drivers name their sensors for engineers. */
export function sensorNames(sensors: Pick<HostTemperature | HostFan, 'id' | 'label' | 'chip' | 'device'>[]) {
  const plain = sensors.map(({ id, label, chip, device }) => {
    if (device) return { id, name: gpuSensor(shortGpu(device), label), part: undefined };
    const part = chips.find(([pattern]) => pattern.test(chip))?.[1];
    const name = /^(?:package id.*|tctl|tdie|cpu[_ -]?thermal)$/i.test(label)
      ? 'CPU'
      : /^(?:temp\d*|composite|edge|sensor)$/i.test(label) && part
        ? part
        : /^fan\d+$/i.test(label)
          ? label.replace(/fan/i, 'Fan ')
          : label || part || chip;
    return { id, name, part };
  });
  const twice = <T extends { name: string }>(all: T[], { name }: T) => all.filter((other) => other.name === name).length > 1;
  const full = plain.map((one) => ({ ...one, name: one.part && one.part !== one.name && twice(plain, one) ? `${one.part}, ${one.name}` : one.name }));
  const counts = new Map<string, number>();
  return new Map(
    full.map((one) => {
      const number = (counts.get(one.name) ?? 0) + 1;
      counts.set(one.name, number);
      return [one.id, twice(full, one) ? `${one.name} ${number}` : one.name];
    }),
  );
}

const Fan = ({ rpm }: { rpm: number }) => (
  <span
    className="monitor-fan monitor-rest"
    data-still={rpm <= 0 || undefined}
    style={{ animationDuration: `${(2600 / Math.max(rpm, 200)).toFixed(2)}s` }}
    aria-hidden="true"
  >
    <Shape name="fan" size={44} />
  </span>
);

const core = /^core \d+$/i;
/** The chip first, its single cores last. */
const inOrder = (sensors: HostTemperature[], names: Map<string, string>) => {
  const rank = ({ id, label }: HostTemperature) => (names.get(id) === 'CPU' ? 0 : core.test(label) ? 2 : 1);
  return [...sensors].sort((left, right) => rank(left) - rank(right));
};

const list = new Intl.ListFormat('en', { type: 'conjunction' });
const few = (names: string[]) => list.format(names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} more`] : names);

export function Sensors({ board }: { board: Board }) {
  const { data, isPending, isError, refetch } = board.sensors;
  if (!data?.available)
    return (
      <p className="monitor-note">
        {isPending ? 'Reading the sensors' : isError ? 'The sensors could not be read.' : data?.available === false ? data.reason : ''}{' '}
        {isError ? (
          <button type="button" className="monitor-plain" onClick={() => void refetch()}>
            Try again
          </button>
        ) : null}
      </p>
    );
  return <Readings board={board} data={data} late={isError || data.stale} />;
}

function Readings({ board, data, late }: { board: Board; data: Extract<HostSensors, { available: true }>; late: boolean }) {
  const names = sensorNames([...data.temperatures, ...data.fans]);
  const nameOf = (id: string) => names.get(id) ?? id;
  const heats = inOrder(
    data.temperatures.filter(({ celsius }) => celsius !== null),
    names,
  );
  const fans = data.fans.filter((fan): fan is HostFan & { rpm: number } => fan.rpm !== null);
  const silent = [...data.temperatures.filter(({ celsius }) => celsius === null), ...data.fans.filter(({ rpm }) => rpm === null)].map(({ id }) =>
    nameOf(id),
  );
  const line = (id: string, max: number, min: number, hot = false, label?: string) => {
    const points = sensorTrail(board.sensorPath, data, id);
    if (points.length < 2) return <small className="monitor-pane-note monitor-first">First reading</small>;
    return (
      <Wave
        lines={[{ key: 'line', label: label ?? nameOf(id), color: hot ? alarm : accent, fill: true, points }]}
        {...sensorView(points)}
        min={min}
        max={Math.max(max, ...points.map(({ value }) => value ?? 0))}
      />
    );
  };
  const warmth = heats.map((sensor): GrowTile => {
    const limit = temperatureLimit(sensor);
    const hot = warm(sensor);
    return {
      key: sensor.id,
      label: nameOf(sensor.id),
      children: () => (
        <>
          <span className="monitor-values">
            <Value label={nameOf(sensor.id)} high={hot}>
              {degrees(sensor.celsius)}
            </Value>
          </span>
          {limit ? (
            <span className="monitor-level monitor-rest">
              <small>{limitOf(sensor)?.label}</small>
              <Meter percent={((sensor.celsius ?? 0) / limit) * 100} high={hot} />
            </span>
          ) : null}
          {line(sensor.id, (limit ?? 90) * 1.12, 0, hot)}
        </>
      ),
    };
  });
  const others = [
    ...fans.map(
      (fan): GrowTile => ({
        key: fan.id,
        label: nameOf(fan.id),
        children: () => (
          <>
            <span className="monitor-values">
              <Value label={nameOf(fan.id)}>
                {fan.rpm ? <Amount text={`${Math.round(fan.rpm / 10) * 10} rpm`} /> : <span className="monitor-off">Off</span>}
              </Value>
            </span>
            <Fan rpm={fan.rpm} />
            {line(fan.id, 1000, 0)}
          </>
        ),
      }),
    ),
  ];
  const several = data.gpus.length > 1;
  const cards = data.gpus.map((gpu): GrowTile => {
    const memory = usagePercent(gpu.memoryUsedBytes, gpu.memoryTotalBytes);
    return {
      key: gpu.id,
      label: shortGpu(gpu.label),
      wide: true,
      opens: gpu.utilizationPercent !== null,
      children: () => (
        <>
          <span className="monitor-values">
            <Value label={shortGpu(gpu.label)} detail={gpu.utilizationPercent === null ? (gpu.note ?? undefined) : undefined}>
              {gpu.utilizationPercent === null ? size(gpu.memoryUsedBytes) : whole(gpu.utilizationPercent)}
            </Value>
          </span>
          <span className="monitor-gpu-levels monitor-rest">
            {gpu.utilizationPercent === null ? null : (
              <span>
                <small>In use</small>
                <Meter percent={gpu.utilizationPercent} />
              </span>
            )}
            {memory === null ? null : (
              <span>
                <small>{`${several ? '' : 'Memory '}${gpuMemory(gpu)}`}</small>
                <Meter percent={memory} />
              </span>
            )}
          </span>
          {gpu.utilizationPercent === null ? null : line(gpu.id, 100, 0, false, shortGpu(gpu.label))}
        </>
      ),
    };
  });
  if (!warmth.length && !others.length && !cards.length) return <p className="monitor-note">This server has no sensors that can be read.</p>;
  return (
    <div className="monitor-stack">
      <GrowRows tiles={warmth} />
      <GrowRows tiles={several ? others : [...others, ...cards]} />
      {several ? <GrowRows tiles={cards} size={3} /> : null}
      {silent.length ? <p className="monitor-note">{`${few(silent)} ${silent.length === 1 ? 'gives' : 'give'} no reading.`}</p> : null}
      {late ? <p className="monitor-note">{`Last read at ${new Date(data.sampledAt).toLocaleTimeString()}.`}</p> : null}
    </div>
  );
}
