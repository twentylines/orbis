import { type KeyboardEvent, type PointerEvent, useId, useLayoutEffect, useRef } from 'react';
import { useReducedMotion } from '@/desktop/motion-preferences';
import type { Reading } from './trails';

export type Line = {
  key: string;
  label: string;
  points: Reading[];
  color?: string;
  /** Only the first line is filled below. */
  fill?: boolean;
};
type Props = {
  lines: Line[];
  from: number;
  to: number;
  min?: number;
  max: number;
  /** Readings further apart than this are not connected. */
  gapMs: number;
  limit?: { value: number; label: string };
  /** Names the chart and makes it readable with the arrow keys. */
  label?: string;
  text?: (at: number) => string;
  inspected?: number | null;
  onInspect?: (at: number | null) => void;
  still?: boolean;
};

export const accent = 'var(--desktop-accent)';
export const quiet = 'color-mix(in srgb, var(--desktop-ink) 58%, transparent)';
export const alarm = 'var(--desktop-negative)';

type Point = [x: number, y: number];
/** Soft curves through the readings, one for each stretch without a gap. */
export function curves(points: Reading[], from: number, to: number, min: number, max: number, gapMs: number): Point[][] {
  const stretches: Point[][] = [];
  let last: number | undefined;
  for (const { at, value } of points) {
    if (value === null || !Number.isFinite(value)) {
      last = undefined;
      continue;
    }
    if (last === undefined || at - last > gapMs) stretches.push([]);
    const height = (Math.min(max, Math.max(min, value)) - min) / (max - min || 1);
    stretches.at(-1)?.push([((at - from) / Math.max(1, to - from)) * 100, 99 - height * 97]);
    last = at;
  }
  return stretches;
}
const round = (value: number) => Number(value.toFixed(2));
export function drawn(points: Point[]) {
  const [first] = points;
  if (!first) return '';
  let path = `M${round(first[0])} ${round(first[1])}`;
  if (points.length === 1) return `${path}h.4`;
  for (let index = 1; index < points.length; index++) {
    const [x0 = 0, y0 = 0] = points[index - 1] ?? [];
    const [x1 = 0, y1 = 0] = points[index] ?? [];
    const middle = round((x0 + x1) / 2);
    path += `C${middle} ${round(y0)} ${middle} ${round(y1)} ${round(x1)} ${round(y1)}`;
  }
  return path;
}

export const nearest = (points: Reading[], at: number) =>
  points.reduce<Reading | undefined>((best, point) => (!best || Math.abs(point.at - at) < Math.abs(best.at - at) ? point : best), undefined);

export function Wave({ lines, from, to, min = 0, max, gapMs, limit, label, text, inspected = null, onInspect, still }: Props) {
  const id = useId().replace(/\W/g, '');
  const reduced = useReducedMotion();
  const picture = useRef<SVGSVGElement>(null);
  const end = useRef(to);
  const span = to - from;
  const shape = useRef(span);
  useLayoutEffect(() => {
    const step = to - end.current;
    const same = shape.current === span;
    end.current = to;
    shape.current = span;
    if (still || reduced || !same || step <= 0 || step > span / 4 || !picture.current?.animate) return;
    // The new reading waits outside at the end. The picture moves on until the next one arrives.
    picture.current.animate([{ transform: `translateX(${(step / span) * 100}%)` }, { transform: 'none' }], Math.min(step, 10_000));
  }, [to, span, still, reduced]);

  const points = lines[0]?.points ?? [];
  const inspect = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    onInspect?.(nearest(points, from + ((event.clientX - box.left) / box.width) * span)?.at ?? null);
  };
  const step = (event: KeyboardEvent<HTMLElement>) => {
    if (!onInspect || !points.length) return;
    const now = inspected === null ? points.length - 1 : points.findIndex(({ at }) => at === inspected);
    const next = { ArrowLeft: now - 1, ArrowRight: now + 1, Home: 0, End: points.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onInspect(points[Math.min(points.length - 1, Math.max(0, next))]?.at ?? null);
  };
  const place = (value: number) => 99 - ((value - min) / (max - min || 1)) * 97;
  const shown = inspected ?? points.at(-1)?.at;
  return (
    <div
      className="monitor-wave"
      {...(label && onInspect
        ? {
            role: 'slider',
            tabIndex: points.length ? 0 : -1,
            'aria-label': label,
            'aria-valuemin': 0,
            'aria-valuemax': Math.max(0, points.length - 1),
            'aria-valuenow': Math.max(
              0,
              points.findIndex(({ at }) => at === shown),
            ),
            'aria-valuetext': shown === undefined ? 'No readings' : text?.(shown),
            onPointerMove: inspect,
            onPointerLeave: () => onInspect(null),
            onBlur: () => onInspect(null),
            onKeyDown: step,
          }
        : { 'aria-hidden': true })}
    >
      <svg ref={picture} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {[...lines].reverse().map(({ key, points: line, color = accent, fill }) => {
          const stretches = curves(line, from, to, min, max, gapMs);
          return (
            <g key={key}>
              {fill ? (
                <>
                  <linearGradient id={`${id}${key}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stopColor={color} stopOpacity="0.36" />
                    <stop offset="1" stopColor={color} stopOpacity="0" />
                  </linearGradient>
                  {stretches.map((part) =>
                    part.length > 1 ? (
                      <path key={`f${part[0]?.[0]}`} d={`${drawn(part)}V101H${round(part[0]?.[0] ?? 0)}Z`} fill={`url(#${id}${key})`} />
                    ) : null,
                  )}
                </>
              ) : null}
              <path
                d={stretches.map(drawn).join('')}
                fill="none"
                stroke={color}
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          );
        })}
      </svg>
      {limit ? (
        <span className="monitor-wave-limit" style={{ top: `${place(limit.value)}%` }}>
          <small>{limit.label}</small>
        </span>
      ) : null}
      {inspected === null ? null : <span className="monitor-wave-mark" style={{ insetInlineStart: `${((inspected - from) / span) * 100}%` }} />}
    </div>
  );
}
