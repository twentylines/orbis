import type { ChartEntry, DrawnBlock, ViewNode } from '@runtipi/common/schemas/template-view';
import { markPrefix } from '@runtipi/common/schemas/theme/basics';
import { createContext, type CSSProperties, type ReactNode, use, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { BlockIcon, iconSource, WidgetPicture } from './widget-icons';
import { useMinute, useWidgetFormat } from './widget-data';
import './widget-view.css';

type Part = Extract<ViewNode, { type: 'part' }>;
type Own = Record<string, string>;
const numbers = (values: Record<string, number | undefined>) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as CSSProperties;

/** Set while a gauge draws what is inside it: a gauge in there is its second ring. */
const InGauge = createContext(false);

function Ring({ double, second }: { double: boolean; second: boolean }) {
  const [side, radius, width] = second ? [104, 34.5, 6] : double ? [104, 47, 9] : [92, 42, 7];
  const circle = { cx: side / 2, cy: side / 2, r: radius, strokeWidth: width, pathLength: 100 };
  return (
    <svg viewBox={`0 0 ${side} ${side}`} aria-hidden="true">
      <circle className="block-groove" {...circle} />
      <circle className="block-amount" {...circle} transform={`rotate(-90 ${side / 2} ${side / 2})`} />
    </svg>
  );
}
const arc = { d: 'M13 96a80 80 0 0 1 160 0', strokeWidth: 13, pathLength: 100 };
/** Both end level, so that in a neighbour drawn the other way round they go on without a kink. */
const waves = ['M0 6C40 18 70 18 112 8C150 -1 192 5 230 5V260H0z', 'M0 14C34 4 62 4 98 12C134 20 190 9 230 9V260H0z'];
function Drawing({ kind, double, second }: { kind: string; double: boolean; second: boolean }) {
  const shade = useId();
  if (kind === 'ring') return <Ring double={double} second={second} />;
  if (kind === 'arc')
    return (
      <svg viewBox="0 0 186 104" aria-hidden="true">
        <path className="block-groove" {...arc} />
        <path className="block-amount" {...arc} />
      </svg>
    );
  if (kind === 'fill')
    return (
      <svg viewBox="0 0 230 230" preserveAspectRatio="none" aria-hidden="true">
        <linearGradient id={shade} x2="0" y2="1">
          <stop className="block-wave-top" />
          <stop className="block-wave-bottom" offset="1" />
        </linearGradient>
        <path className="block-wave-back" d={waves[0]} />
        <path d={waves[1]} fill={`url(#${shade})`} />
      </svg>
    );
  return null;
}

function Gauge({ node, block, own, children }: { node: Part; block: DrawnBlock; own: Own; children: ReactNode }) {
  const second = use(InGauge);
  const { kind = 'ring', icon, text = '' } = block;
  const unknown = typeof node.percent !== 'number';
  const double = node.children.some((child) => child.type === 'part' && child.name === 'gauge');
  return (
    <div
      part="gauge"
      data-kind={kind}
      data-level={block.tone}
      data-tint={block.tint}
      data-unknown={unknown || undefined}
      data-empty={!node.percent || undefined}
      data-second={second || undefined}
      data-double={double || undefined}
      style={numbers({ '--orbis-value': node.percent ?? 0 })}
      {...own}
    >
      <span className="visually-hidden">{[block.label, text].filter(Boolean).join(': ')}</span>
      <div part="gauge.track" aria-hidden="true">
        <div part="gauge.bar" />
      </div>
      <div part="gauge.drawing" aria-hidden="true">
        <Drawing kind={kind} double={double} second={second} />
      </div>
      {icon ? (
        <span part="gauge.icon" {...iconSource(icon)} data-tint={icon.startsWith(markPrefix) ? icon : undefined} aria-hidden="true">
          <WidgetPicture name={icon} />
        </span>
      ) : null}
      <span part="gauge.value" aria-hidden="true">
        {text}
      </span>
      <InGauge value={true}>{children}</InGauge>
    </div>
  );
}

/** Room a value takes, in digits. A long one is written smaller instead of leaving its tile. */
const lengthOf = ({ number = '', unit = '' }: DrawnBlock) => number.length + (unit === '%' ? 0.6 : unit.length * 0.55 + (unit ? 0.4 : 0));
function Value({ block, own, children }: { block: DrawnBlock; own: Own; children: ReactNode }) {
  const { number, unit, detail } = block;
  return (
    <div part="value" data-level={block.tone} style={numbers({ '--orbis-length': Math.max(1, lengthOf(block)) })} {...own}>
      <span className="block-figure">
        <span part="value.number">{number}</span>
        {unit ? <span part="value.unit">{/^[%KM]$/.test(unit) ? unit : ` ${unit}`}</span> : null}
        {children}
      </span>
      {detail ? <span part="value.detail">{detail}</span> : null}
    </div>
  );
}

const point = (number: number) => Math.round(number * 100) / 100;
/** From reading to reading, level at each of them, so the line never claims more than was read. */
function softLine(entries: readonly ChartEntry[]) {
  const step = 100 / Math.max(1, entries.length - 1);
  return entries.reduce((path, { value }, at) => {
    const y = point(100 - value);
    if (!at) return `M0 ${y}`;
    const middle = point((at - 0.5) * step);
    return `${path}C${middle} ${point(100 - (entries[at - 1]?.value ?? 0))} ${middle} ${y} ${point(at * step)} ${y}`;
  }, '');
}
function Line({ entries: read }: { entries: readonly ChartEntry[] }) {
  const shade = useId();
  const entries = read.length === 1 ? [...read, ...read] : read;
  if (!entries.length) return null;
  const line = softLine(entries);
  const thin = { fill: 'none', vectorEffect: 'non-scaling-stroke' } as const;
  return (
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <linearGradient id={shade} x2="0" y2="1">
        <stop className="block-area-top" />
        <stop className="block-area-bottom" offset="1" />
      </linearGradient>
      <path part="chart.area" d={`${line}V100H0Z`} fill={`url(#${shade})`} />
      <path part="chart.curve" d={line} {...thin} />
      <polyline
        part="chart.line"
        points={entries.map(({ value }, at) => `${point((at * 100) / (entries.length - 1))},${point(100 - value)}`).join(' ')}
        {...thin}
      />
    </svg>
  );
}
/** Every reading keeps its distance to the next, so the line moves to the left like the paper of a recorder. */
function LiveLine({ entries, step }: { entries: readonly ChartEntry[]; step: number }) {
  if (entries.length < 2) return null;
  const width = (entries.length - 1) * step;
  const points = entries.map(({ value }, at) => `${at * step},${point(100 - value)}`).join(' ');
  return (
    <svg className="block-live" style={{ width }} viewBox={`0 0 ${width} 100`} preserveAspectRatio="none" aria-hidden="true">
      <polygon part="chart.area" points={`${points} ${width},100 0,100`} />
      <polyline part="chart.line" points={points} fill="none" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
function Chart({ block, own }: { block: DrawnBlock; own: Own }) {
  const { kind = 'line', entries = [], labels, each, text, label, from, step, moved } = block;
  return (
    <div
      part="chart"
      data-kind={kind}
      data-level={block.tone}
      data-tint={block.tint}
      data-empty={!entries.length || undefined}
      data-picked={entries.some(({ marked }) => marked) || undefined}
      role="img"
      aria-label={[label, text].filter(Boolean).join(': ')}
      style={numbers({ '--orbis-from': from ?? 0, '--orbis-count': Math.max(1, entries.length), '--orbis-step': moved })}
      {...own}
    >
      <div part="chart.plot">
        {kind === 'line' ? (
          step ? (
            <LiveLine entries={entries} step={step} />
          ) : (
            <Line entries={entries} />
          )
        ) : (
          entries.map(({ value, from: start, tone, marked }, at) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: A bar is its place in the row, so its height glides when the number changes.
              key={at}
              part="chart.bar"
              data-level={tone}
              data-marked={marked}
              style={numbers({ '--orbis-value': value, '--orbis-from': start })}
            />
          ))
        )}
      </div>
      {labels ? (
        <div part="chart.labels" data-each={each}>
          {labels.map((written, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: Two labels can say the same, for example the midnights around a day.
            <span key={at} part="chart.label">
              {written}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const numerals = [
  [12, 101, 38],
  [3, 171, 107.5],
  [6, 101, 177],
  [9, 31, 107.5],
];
const Dial = () => (
  <svg viewBox="0 0 202 202" aria-hidden="true">
    {Array.from({ length: 60 }, (_, minute) => (
      <line
        // biome-ignore lint/suspicious/noArrayIndexKey: There are always sixty marks.
        key={minute}
        className={minute % 5 ? 'block-minute' : 'block-hour'}
        x1="101"
        x2="101"
        y1="9"
        y2={minute % 5 ? 13 : 20}
        transform={`rotate(${minute * 6} 101 101)`}
      />
    ))}
    {numerals.map(([hour, x, y]) => (
      <text key={hour} x={x} y={y}>
        {hour}
      </text>
    ))}
  </svg>
);
const dateSpots = { below: 180, above: 0, right: 90, left: 270 };
/** Two hands always leave one of the four spots free. */
export const dateSpot = (...hands: number[]) =>
  Object.entries(dateSpots).find(([, at]) => hands.every((hand) => Math.abs(((hand - at + 540) % 360) - 180) >= 45))?.[0] ?? 'below';
const secondsOf = (time: number) => new Date(time).getSeconds() * 6;
function Clock({ kind = 'dial', own }: { kind: string | undefined; own: Own }) {
  const visible = useWindowVisible();
  const now = useMinute(visible);
  const format = useWidgetFormat();
  const still = useReducedMotion();
  const ref = useRef<HTMLDivElement>(null);
  const [start] = useState(() => secondsOf(Date.now()));
  const seconds = kind === 'dial' && !still;
  useEffect(() => {
    if (!seconds || !visible) return;
    let timer: ReturnType<typeof setTimeout>;
    const step = () => {
      const time = Date.now();
      ref.current?.style.setProperty('--orbis-second', String(secondsOf(time)));
      timer = setTimeout(step, 1000 - (time % 1000) + 5);
    };
    step();
    return () => clearTimeout(timer);
  }, [seconds, visible]);
  const at = new Date(now);
  const day = `${at.toLocaleDateString(undefined, { weekday: 'short' })} ${at.getDate()}`;
  const [time, date] = [format(now, 'time'), format(now, 'date')];
  const hour = (at.getHours() % 12) * 30 + at.getMinutes() / 2;
  const minute = at.getMinutes() * 6;
  return (
    <div
      ref={ref}
      part="clock"
      data-kind={kind}
      data-date={kind === 'dial' ? dateSpot(hour, minute) : undefined}
      role="img"
      aria-label={`${time}, ${date}`}
      style={numbers({
        '--orbis-hour': hour,
        '--orbis-minute': minute,
        '--orbis-second': seconds ? start : undefined,
      })}
      {...own}
    >
      {kind === 'dial' ? (
        <>
          <span part="clock.drawing">
            <Dial />
          </span>
          <span part="clock.date">{day}</span>
          <span part="clock.hour" />
          <span part="clock.minute" />
          {seconds ? <span part="clock.second" /> : null}
        </>
      ) : (
        <>
          <span part="clock.time">{time}</span>
          <span part="clock.date">{date}</span>
        </>
      )}
    </div>
  );
}

/** Draws one block, or answers undefined for what is not one. */
export function drawBlock(node: Part, own: Own, children: ReactNode, press?: (() => void) | undefined, grey = false): ReactNode | undefined {
  const { name, block } = node;
  if (!block) return undefined;
  const shared = { 'data-kind': block.kind, 'data-level': block.tone, 'data-tint': block.tint, ...own };
  switch (name) {
    case 'gauge':
      return (
        <Gauge node={node} block={block} own={own}>
          {children}
        </Gauge>
      );
    case 'value':
      return (
        <Value block={block} own={own}>
          {children}
        </Value>
      );
    case 'chart':
      return <Chart block={block} own={own} />;
    case 'icon':
      return <BlockIcon block={block} own={own} />;
    case 'clock':
      return <Clock kind={block.kind} own={own} />;
    case 'icons':
      return (
        <div part="icons" {...shared}>
          {children}
          {block.more ? (
            <span part="icons.more">
              +{block.more}
              <span className="visually-hidden"> more</span>
            </span>
          ) : null}
        </div>
      );
    case 'status':
      return (
        <span part="status" {...shared}>
          <span part="status.icon" aria-hidden="true" />
          <span part="status.label">{children}</span>
        </span>
      );
    case 'fact':
      return (
        <div part="fact" {...shared}>
          <span part="fact.label">{block.label}</span> <span part="fact.value">{children}</span>
        </div>
      );
    case 'button': {
      if (!press && !grey) return null;
      const icon = block.icon ? (
        <span part="button.icon" aria-hidden="true">
          <WidgetPicture name={block.icon} small />
        </span>
      ) : null;
      const pressed = {
        type: 'button',
        part: 'button',
        'data-action': node.press?.action,
        ...shared,
        onClick: press,
        ...(grey && { disabled: true }),
      } as const;
      return block.kind === 'round' ? (
        <button {...pressed} aria-label={block.label}>
          {icon}
        </button>
      ) : (
        <Button {...pressed} {...(block.kind === 'primary' && { intent: 'primary' as const })}>
          {icon}
          {block.label}
          {children}
        </Button>
      );
    }
    default:
      return (
        <div part={name} {...shared}>
          {children}
        </div>
      );
  }
}
