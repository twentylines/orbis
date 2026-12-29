import { type ReactNode, useState } from 'react';
import type { MetricHistoryRange } from '@runtipi/common/schemas/metric-history';
import { type View, ranges } from './readings';
import { Choices } from './tiles';
import { type Line, nearest, Wave } from './wave';

export type Series = Omit<Line, 'color'> & { color: string; text: (value: number | null | undefined) => string; now?: number | null };

export const RangeChoices = ({ range, onRange }: { range: MetricHistoryRange; onRange: (range: MetricHistoryRange) => void }) => (
  <Choices small label="Time" value={range} choices={ranges} onChange={onRange} />
);

const moment = (at: number, span: number) =>
  new Date(at).toLocaleString(
    undefined,
    span > 36e5 * 25
      ? { weekday: 'short', hour: '2-digit', minute: '2-digit' }
      : { hour: '2-digit', minute: '2-digit', ...(span < 36e5 ? { second: '2-digit' } : {}) },
  );

/** A chart in a pane of its own: what the lines are, their readings, the time and the lines. */
export function ChartPane({
  id,
  label,
  series,
  view,
  max,
  min,
  limit,
  loading,
  trouble,
  empty = 'No readings yet',
  controls,
}: {
  /** Another one brings the lines in again. */
  id: string;
  label: string;
  series: Series[];
  view: View;
  max: number;
  min?: number;
  limit?: { value: number; label: string };
  loading?: boolean;
  trouble?: string | null;
  empty?: string;
  controls?: ReactNode;
}) {
  const [at, setAt] = useState<number | null>(null);
  const span = view.to - view.from;
  const points = series[0]?.points ?? [];
  const seen = at !== null && points.some((point) => point.at === at) ? at : null;
  const reading = ({ points: own, now, text }: Series) => text(seen === null ? (now ?? own.at(-1)?.value) : nearest(own, seen)?.value);
  const blank = !loading && !points.some(({ value }) => value !== null);
  return (
    <div className="monitor-pane">
      <div className="monitor-pane-head">
        <span className="monitor-keys">
          {series.map((line) => (
            <span key={line.key}>
              <i style={{ background: line.color }} />
              {line.label}
              <b>{reading(line)}</b>
            </span>
          ))}
          {seen === null ? null : <span className="monitor-key-time">{moment(seen, span)}</span>}
        </span>
        {controls}
      </div>
      <Wave
        key={id}
        lines={series}
        {...view}
        min={min}
        max={max}
        limit={limit}
        label={label}
        inspected={seen}
        onInspect={setAt}
        text={(when) => `${moment(when, span)}, ${series.map((line) => `${line.label} ${line.text(nearest(line.points, when)?.value)}`).join(', ')}`}
      />
      {trouble || blank ? <small className="monitor-pane-note">{trouble ?? empty}</small> : null}
    </div>
  );
}
