import type { CSSProperties } from 'react';
import type { Telemetry } from '@/desktop/telemetry';
import { percentReading, processorWindowMs } from '../components/logical-processor-history';
import { whole } from './readings';
import { coreTrail } from './trails';
import { Wave } from './wave';

/** What the bars and graphs stand for. A chip with two threads per core has more of them than cores. */
export function processors(sample: Telemetry | undefined) {
  const host = sample?.cpu.scope === 'host-proc';
  const values = (sample?.cpu.perCorePercent ?? []).map((value) => (host ? percentReading(value) : null));
  const cores = sample?.cpu.cores ?? null;
  const threads = values.length;
  const name = cores === null || cores === threads ? 'Core' : 'Thread';
  const count = cores ?? threads;
  const clock = sample?.cpu.reportedClockGHz;
  return {
    values,
    name,
    count: count ? String(count) : '–',
    label: name === 'Core' && count === 1 ? 'Core' : 'Cores',
    threads: name === 'Thread' ? `${threads} threads` : null,
    clock: clock && Number.isFinite(clock) ? `${clock.toFixed(2)} GHz` : null,
  };
}

/** Many bars become one bar for each group of neighbours. */
export function grouped(values: (number | null)[], most: number) {
  const each = Math.ceil(values.length / most);
  if (each <= 1) return values;
  return Array.from({ length: Math.ceil(values.length / each) }, (_, index) => {
    const known = values.slice(index * each, (index + 1) * each).filter((value) => value !== null);
    return known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : null;
  });
}

const tall = (value: number | null) => ({ blockSize: `${value ?? 0}%` });

export const SmallBars = ({ values, most }: { values: (number | null)[]; most: number }) => (
  <span className="monitor-small-bars" data-many={(values.length > 8 && most > 8) || undefined} aria-hidden="true">
    {grouped(values, most).map((value, index) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: A processor is its place.
      <i key={index}>
        <s style={tall(value)} />
      </i>
    ))}
  </span>
);

export const CoreBars = ({ values }: { values: (number | null)[] }) => (
  <span className="monitor-core-bars" data-many={values.length > 12 || undefined} data-crowd={values.length > 24 || undefined} aria-hidden="true">
    {values.map((value, index) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: A processor is its place.
      <span key={index}>
        <small>{whole(value)}</small>
        <i>
          <s style={tall(value)} />
        </i>
        <small>{index + 1}</small>
      </span>
    ))}
  </span>
);

/** As few empty places in the last row as possible. */
export const columnsFor = (count: number) =>
  count <= 8 ? (count % 3 ? 4 : 3) : ([8, 6, 7, 5].find((columns) => count % columns === 0) ?? (count > 24 ? 8 : 6));

/** A live graph for every processor, over the last minute. */
export function CoreGraphs({ path, sample }: { path: string; sample: Telemetry | undefined }) {
  const trail = coreTrail(path, sample);
  const { values, name } = processors(sample);
  const to = trail.at(-1)?.at ?? 0;
  const columns = columnsFor(values.length);
  return (
    <ul
      className="monitor-cores"
      data-many={values.length > 8 || undefined}
      style={{ '--columns': Math.min(columns, Math.max(1, values.length)), '--few': columns > 6 && values.length % 4 === 0 ? 4 : 3 } as CSSProperties}
    >
      {values.map((value, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: A processor is its place.
        <li key={index}>
          <p>
            <span>{columns > 6 ? index + 1 : `${name} ${index + 1}`}</span>
            <b>{whole(value)}</b>
          </p>
          <Wave
            lines={[{ key: 'use', label: name, fill: true, points: trail.map(({ at, values: own }) => ({ at, value: own[index] ?? null })) }]}
            from={to - processorWindowMs + 2000}
            to={to}
            max={100}
            gapMs={12_000}
          />
        </li>
      ))}
    </ul>
  );
}
