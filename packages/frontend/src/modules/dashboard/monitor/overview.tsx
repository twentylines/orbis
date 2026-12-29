import { useState } from 'react';
import { cpuTemperature } from '../components/system-readings';
import { temperatureLimit } from '../components/system-health';
import { RangeChoices } from './chart';
import { CoreBars, processors, SmallBars } from './processors';
import { type Board, degrees, highest, limitOf, speed, uptimeParts, useNetworkRecorded, useRange, useSteady, warm } from './readings';
import { Amount, Arc, type TileContent, Tiles, Value } from './tiles';
import { sensorTrail, sensorView } from './trails';
import { accent, alarm, quiet, Wave } from './wave';

function useSince(board: Board) {
  const uptime = board.sample?.cpu.uptimeSeconds;
  const started = useSteady(board.sample && uptime != null ? Date.parse(board.sample.sampledAt) - uptime * 1000 : null, 60_000);
  return started === null
    ? ''
    : `Since ${new Date(started).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
}

export function Overview({ board }: { board: Board }) {
  const { sample, network, sensors, sensorPath } = board;
  const [open, setOpen] = useState<string | null>(null);
  const [range, onRange] = useRange();
  const { download, upload, view, trouble } = useNetworkRecorded(range, board);
  const sensor = cpuTemperature(sensors.data);
  const limit = sensor ? temperatureLimit(sensor) : null;
  const heat = sensorTrail(sensorPath, sensors.data, sensor?.id);
  const hot = warm(sensor);
  const cores = processors(sample);
  const [amount, unit, rest] = uptimeParts(sample?.cpu.uptimeSeconds);
  const since = useSince(board);
  const tiles: TileContent[] = [
    {
      key: 'network',
      label: 'Network',
      share: 2,
      children: ({ open: on }) => (
        <>
          <span className="monitor-values">
            <Value label="Download">
              <Amount text={speed(network?.rxBytesPerSecond)} />
            </Value>
            <Value label="Upload" extra>
              <Amount text={speed(network?.txBytesPerSecond)} />
            </Value>
          </span>
          <Wave
            key={range}
            lines={[
              { key: 'down', label: 'Download', color: accent, fill: true, points: download },
              { key: 'up', label: 'Upload', color: quiet, points: upload },
            ]}
            {...view}
            max={highest(download, upload)}
          />
          {trouble && on ? <small className="monitor-pane-note">{trouble}</small> : null}
          <span className="monitor-tile-controls" inert={!on}>
            <RangeChoices range={range} onRange={onRange} />
          </span>
        </>
      ),
    },
    {
      key: 'temperature',
      label: 'Temperature',
      opens: sensor !== null,
      children: () => (
        <>
          <span className="monitor-values">
            <Value label="Temperature" high={hot} detail={sensor || !sensors.data ? undefined : 'No sensor'}>
              {degrees(sensor?.celsius)}
            </Value>
          </span>
          {sensor ? (
            <>
              <Arc percent={limit && sensor.celsius !== null ? (sensor.celsius / limit) * 100 : null} high={hot}>
                {limitOf(sensor)?.label ?? ''}
              </Arc>
              <Wave
                lines={[{ key: 'heat', label: 'Temperature', color: hot ? alarm : accent, fill: true, points: heat }]}
                {...sensorView(heat)}
                min={30}
                max={limit ? limit + (limit - 30) * 0.32 : 110}
                limit={limitOf(sensor)}
              />
              {heat.length < 2 ? <small className="monitor-pane-note monitor-first">The line starts with the next reading</small> : null}
            </>
          ) : null}
        </>
      ),
    },
    {
      key: 'cores',
      label: cores.label,
      opens: cores.values.length > 0,
      children: ({ tight }) => (
        <>
          <span className="monitor-values">
            <Value label={cores.label} detail={cores.clock ?? undefined}>
              {cores.count}
            </Value>
            {cores.threads ? (
              <Value label="Threads" late>
                {cores.values.length}
              </Value>
            ) : null}
          </span>
          <SmallBars values={cores.values} most={tight ? 8 : 16} />
          <CoreBars values={cores.values} />
        </>
      ),
    },
    {
      key: 'uptime',
      label: 'Uptime',
      opens: false,
      children: () => (
        <>
          <span className="monitor-values">
            <Value label="Uptime" detail={rest}>
              <Amount text={`${amount} ${unit}`} />
            </Value>
          </span>
          <small className="monitor-tile-foot">{since}</small>
        </>
      ),
    },
  ];
  return <Tiles tiles={tiles} open={open} onOpen={setOpen} />;
}
