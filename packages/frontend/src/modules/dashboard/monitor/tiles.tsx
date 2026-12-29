import { type CSSProperties, type KeyboardEvent, type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';

export type Rect = { left: number; top: number; width: number; height: number };
const gap = 10;
const slim = 92;

/** Where the tiles stand. The open one takes the room, the others make place for it. */
export function tileRects(shares: number[], open: number, width: number): { rects: Rect[]; height: number } {
  const count = shares.length;
  if (width < 570) {
    const large = Math.max(0, open);
    const height = open < 0 ? 160 : 226;
    const low = open < 0 ? 164 : 104;
    const small = (width - (count - 2) * gap) / Math.max(1, count - 1);
    let place = 0;
    const rects = shares.map((_, index) =>
      index === large ? { left: 0, top: 0, width, height } : { left: place++ * (small + gap), top: height + gap, width: small, height: low },
    );
    return { rects, height: count > 1 ? height + gap + low : height };
  }
  const height = open < 0 ? 190 : 236;
  const free = width - (count - 1) * gap;
  const all = shares.reduce((sum, share) => sum + share, 0);
  let left = 0;
  const rects = shares.map((share, index) => {
    const own = open < 0 ? (free * share) / all : index === open ? free - (count - 1) * slim : slim;
    const rect = { left, top: 0, width: own, height };
    left += own + gap;
    return rect;
  });
  return { rects, height };
}

/** The width of an element, before it is painted. */
export function useWidth<T extends HTMLElement>() {
  const place = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = place.current;
    if (!element) return;
    const measure = () => element.clientWidth && setWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [place, width] as const;
}

export type TileContent = {
  key: string;
  label: string;
  share?: number;
  /** Without it the tile does not open. */
  opens?: boolean;
  children: (state: { open: boolean; tight: boolean }) => ReactNode;
};

/** Tiles in one row. A press on one lets it grow, a second press or Escape closes it. */
export function Tiles({ tiles, open, onOpen }: { tiles: TileContent[]; open: string | null; onOpen: (key: string | null) => void }) {
  const [place, width] = useWidth<HTMLDivElement>();
  const at = tiles.findIndex(({ key }) => key === open);
  const { rects, height } = tileRects(
    tiles.map(({ share = 1 }) => share),
    at,
    width,
  );
  const narrow = width < 570;
  // A new size of the window is not a movement.
  const drawnAt = useRef(0);
  const still = drawnAt.current !== width;
  useLayoutEffect(() => {
    drawnAt.current = width;
  }, [width]);
  return (
    <div
      ref={place}
      className="monitor-tiles"
      data-still={still || undefined}
      data-narrow={narrow || undefined}
      style={{ height: width ? height : 190 }}
    >
      {width
        ? tiles.map(({ key, label, opens = true, children }, index) => {
            const on = index === at;
            const tight = (at >= 0 && !on) || (narrow && index !== Math.max(0, at));
            return (
              <div
                key={key}
                className="monitor-tile"
                data-open={on || undefined}
                data-tight={tight || undefined}
                data-low={(narrow && at >= 0 && !on) || undefined}
                data-opens={opens || undefined}
                style={rects[index]}
              >
                {opens ? <Hit label={label} open={on} toggle={() => onOpen(on ? null : key)} /> : null}
                {children({ open: on, tight })}
              </div>
            );
          })
        : null}
    </div>
  );
}

export const closeOnEscape = (open: boolean, close: () => void) => (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || !open || event.defaultPrevented) return;
  event.preventDefault();
  event.stopPropagation();
  close();
};
/** The whole tile is its button. */
const Hit = ({ label, open, toggle }: { label: string; open: boolean; toggle: () => void }) => (
  <button type="button" className="monitor-hit" aria-label={label} aria-expanded={open} onClick={toggle} onKeyDown={closeOnEscape(open, toggle)} />
);

/** A number with its unit written small. */
export function Amount({ text }: { text: string }) {
  const [amount, ...unit] = text.split(' ');
  return (
    <>
      {amount}
      {unit.length ? <em> {unit.join(' ')}</em> : null}
    </>
  );
}

/** One reading with its name above. */
export function Value({
  label,
  children,
  detail,
  high,
  extra,
  late,
}: {
  label: string;
  children: ReactNode;
  detail?: ReactNode;
  high?: boolean;
  /** Leaves when the tile has no room. */
  extra?: boolean;
  /** Comes when the tile is open. */
  late?: boolean;
}) {
  return (
    <span className="monitor-value" data-extra={extra || undefined} data-late={late || undefined}>
      <small>{label}</small>
      <b data-high={high || undefined}>{children}</b>
      {detail ? <small className="monitor-value-detail">{detail}</small> : null}
    </span>
  );
}

export function Meter({ percent, high }: { percent: number | null; high?: boolean }) {
  return (
    <span className="monitor-meter" data-high={high || undefined} aria-hidden="true">
      <i style={{ inlineSize: `${Math.min(100, Math.max(0, percent ?? 0))}%` }} />
    </span>
  );
}

export function Arc({ percent, high, children }: { percent: number | null; high?: boolean; children?: string }) {
  const curve = 'M8 62A52 52 0 0 1 112 62';
  return (
    <span className="monitor-arc" data-high={high || undefined} aria-hidden="true">
      <svg viewBox="0 0 120 66" aria-hidden="true">
        <path d={curve} />
        <path d={curve} pathLength="100" strokeDasharray={`${Math.min(100, Math.max(0, percent ?? 0))} 101`} data-value />
        {children ? (
          <text x="60" y="60" textAnchor="middle">
            {children}
          </text>
        ) : null}
      </svg>
    </span>
  );
}

export function Choices<T extends string>({
  label,
  value,
  choices,
  onChange,
  small,
}: {
  label: string;
  value: T;
  choices: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
  small?: boolean;
}) {
  return (
    <SelectionGroup as="fieldset" className="monitor-choices" data-small={small || undefined}>
      <legend className="visually-hidden">{label}</legend>
      {choices.map(([key, name]) => (
        <button type="button" key={key} aria-pressed={key === value} onClick={() => onChange(key)}>
          <span className="orbis-control-label">{name}</span>
        </button>
      ))}
    </SelectionGroup>
  );
}

export const Facts = ({ values }: { values: (readonly [string, ReactNode])[] }) =>
  values.length > 0 && (
    <dl className="monitor-facts" style={{ '--facts': values.length } as CSSProperties}>
      {values.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );

/** Cards that choose what stands below. The chosen one is wider. */
export function Picks({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: { key: string; name: string; detail: ReactNode; alarm?: boolean; icon: ReactNode }[];
}) {
  return (
    <fieldset className="monitor-picks">
      <legend className="visually-hidden">{label}</legend>
      {children.map(({ key, name, detail, alarm, icon }) => (
        <button type="button" key={key} className="monitor-pick" aria-pressed={key === value} onClick={() => onChange(key)}>
          {icon}
          <span>
            <strong>{name}</strong>
            <small data-high={alarm || undefined}>{detail}</small>
          </span>
        </button>
      ))}
    </fieldset>
  );
}

/** Rows of tiles. A press on one gives it the room of its neighbours, a second press or Escape closes it. */
export function GrowRows({ tiles, size = 4, kind }: { tiles: GrowTile[]; size?: number; kind?: 'charts' }) {
  const [open, setOpen] = useState<string | null>(null);
  return rowsOf(tiles, size).map((row) => (
    <div key={row[0]?.key} className="monitor-row" data-kind={kind} data-opened={row.some(({ key }) => key === open) || undefined}>
      {row.map(({ key, label, wide, opens = true, children }) => {
        const on = opens && key === open;
        return (
          <div key={key} className="monitor-tile" data-open={on || undefined} data-wide={wide || undefined} data-opens={opens || undefined}>
            {opens ? <Hit label={label} open={on} toggle={() => setOpen(on ? null : key)} /> : null}
            {children(on)}
          </div>
        );
      })}
    </div>
  ));
}
export type GrowTile = { key: string; label: string; wide?: boolean; opens?: boolean; children: (open: boolean) => ReactNode };

/** Rows of the same length where the number allows it, and never a last tile alone. */
export function rowsOf<T>(items: T[], size: number): T[][] {
  const even = [size, size - 1, size + 1].find((count) => items.length % count === 0);
  const rows = items.length > size && even ? items.length / even : Math.ceil(items.length / size);
  const each = Math.floor(items.length / rows);
  const longer = items.length % rows;
  const start = (row: number) => row * each + Math.min(row, longer);
  return Array.from({ length: rows }, (_, row) => items.slice(start(row), start(row + 1)));
}
