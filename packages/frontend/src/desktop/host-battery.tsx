import { usePanelPosition } from './use-panel-position';
import { readJson } from '@/lib/dashboard-json';
import { hostTelemetryQueryKey, telemetryFreshMs } from './telemetry';
import { useWindowVisible } from './window-visibility';
import { useConnectionStore } from '@/stores/connection-store';
import type { HostBattery, HostTelemetry } from '@runtipi/common/schemas';
import { useQuery } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { IconBolt, IconClock, IconHeart } from '@tabler/icons-react';
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import './host-battery.css';

const path = hostTelemetryQueryKey[1];

type BatterySample = { battery: HostBattery; receivedAt: number };

export function visibleHostBattery(
  reading: HostTelemetry | undefined,
  failed: boolean,
  previous: BatterySample | null,
  receivedAt: number,
  now: number,
): BatterySample | null {
  if (failed || !reading) return null;
  const recent = (time: number) => Number.isFinite(time) && now >= time && now - time <= 90_000;
  if (reading.available && !reading.stale) {
    // Host freshness is checked on the server; client and host clocks can differ.
    return reading.battery && recent(receivedAt) ? { battery: reading.battery, receivedAt } : null;
  }
  const retrying = reading.available ? reading.stale : reading.reason === 'Collecting host readings.';
  return retrying && previous && recent(previous.receivedAt) ? previous : null;
}

const cell = { width: 30, height: 16, radius: 5.4 };
const bolt = 'M30.6 1.4 24.4 9h3.9l-1 5.6L33.6 7h-4Z';

export function BatteryGlyph({ battery, variant = 'toolbar' }: { battery: HostBattery; variant?: 'toolbar' | 'panel' }) {
  const id = useId();
  const { percent, charging } = battery;
  const label = `Host battery ${percent}%${charging === true ? ', charging' : charging === false ? ', not charging' : ''}`;
  const number = (tone: 'track' | 'fill') => (
    <text className="desktop-battery-number" data-tone={tone} x={charging ? 12.6 : 15} y="8" dy="0.35em" data-long={percent > 99 || undefined}>
      {percent}
    </text>
  );
  return (
    <span
      className="desktop-battery"
      role="img"
      aria-label={label}
      data-state={charging ? 'charging' : percent <= 10 ? 'critical' : percent <= 20 ? 'low' : 'normal'}
      data-variant={variant}
      style={{ '--battery-level': `${percent}%` } as CSSProperties}
    >
      <svg viewBox="0 0 34 16" aria-hidden="true" focusable="false">
        <defs>
          <clipPath id={`${id}cell`}>
            <rect width={cell.width} height={cell.height} rx={cell.radius} />
          </clipPath>
          <clipPath id={`${id}level`}>
            <rect className="desktop-battery-level" width={cell.width} height={cell.height} />
          </clipPath>
          <mask id={`${id}bolt`} maskUnits="userSpaceOnUse" x="0" y="0" width="34" height="16">
            <rect width="34" height="16" fill="white" />
            <path d={bolt} fill="black" stroke="black" strokeWidth="4" strokeLinejoin="round" />
          </mask>
        </defs>
        <g mask={charging ? `url(#${id}bolt)` : undefined}>
          <g clipPath={`url(#${id}cell)`}>
            <rect className="desktop-battery-track" width={cell.width} height={cell.height} />
            {number('track')}
            <g clipPath={`url(#${id}level)`}>
              <rect className="desktop-battery-fill" width={cell.width} height={cell.height} />
              {number('fill')}
            </g>
          </g>
        </g>
        {charging ? (
          <path className="desktop-battery-charging" d={bolt} />
        ) : (
          <path className="desktop-battery-cap" d="M31.4 5h.2A2.4 2.4 0 0 1 34 7.4v1.2a2.4 2.4 0 0 1-2.4 2.4h-.2Z" />
        )}
      </svg>
    </span>
  );
}

const availableNumber = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const wattHours = (value: number) => `${Number(value.toFixed(1))} Wh`;

export function batteryStateLabel(battery: HostBattery) {
  switch (battery.state) {
    case 'charging':
      return 'Charging';
    case 'discharging':
      return 'On battery';
    case 'full':
      return 'Fully charged';
    case 'idle':
      return 'Not charging';
    case 'unknown':
      return 'Power state unavailable';
    default:
      return battery.charging === true ? 'Charging' : battery.charging === false ? 'Not charging' : 'Power state unavailable';
  }
}

export function batteryTimeLabel(battery: HostBattery) {
  const state = battery.state ?? (battery.charging === true ? 'charging' : 'unknown');
  const label = state === 'charging' ? 'Time to full' : state === 'discharging' ? 'Time remaining' : 'Time estimate';
  const seconds = battery.timeRemainingSeconds;
  if (!availableNumber(seconds) || (state !== 'charging' && state !== 'discharging')) return { label, value: 'Unavailable' };
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 1) return { label, value: 'Less than a minute' };
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return { label, value: `${hours ? `${hours}h` : ''}${hours && rest ? ' ' : ''}${rest ? `${rest}m` : ''} estimated` };
}

export function BatteryDetails({ battery }: { battery: HostBattery }) {
  const time = batteryTimeLabel(battery);
  const estimated = time.value.endsWith(' estimated');
  const health = availableNumber(battery.healthPercent) ? Math.min(100, battery.healthPercent) : null;
  const capacity = availableNumber(battery.energyFullWh)
    ? `${wattHours(battery.energyFullWh)}${availableNumber(battery.energyDesignWh) ? ` / ${wattHours(battery.energyDesignWh)} design` : ''}`
    : 'Unavailable';
  const powerLabel =
    battery.state === 'discharging' ? 'Discharge rate' : battery.state === 'charging' || battery.charging === true ? 'Charging power' : 'Power draw';
  return (
    <>
      <div className="desktop-battery-heading">
        <span className="desktop-battery-hero" aria-hidden="true">
          <BatteryGlyph battery={battery} variant="panel" />
        </span>
        <span>
          <strong>{batteryStateLabel(battery)}</strong>
          {availableNumber(battery.energyNowWh) ? <small>{wattHours(battery.energyNowWh)} stored</small> : null}
        </span>
      </div>
      <dl className="desktop-battery-metrics">
        <div>
          <dt>
            <IconClock size={16} aria-hidden="true" />
            <span className="orbis-control-label">{time.label}</span>
          </dt>
          <dd data-unavailable={time.value === 'Unavailable'}>
            {estimated ? time.value.slice(0, -10) : time.value}
            {estimated ? <small>Estimated</small> : null}
          </dd>
        </div>
        <div>
          <dt>
            <IconBolt size={16} aria-hidden="true" />
            <span className="orbis-control-label">{powerLabel}</span>
          </dt>
          <dd data-unavailable={!availableNumber(battery.powerWatts)}>
            {availableNumber(battery.powerWatts) ? `${Number(battery.powerWatts.toFixed(1))} W` : 'Unavailable'}
          </dd>
        </div>
      </dl>
      <div className="desktop-battery-health">
        <div className="desktop-battery-health-heading">
          <span>
            <IconHeart size={16} aria-hidden="true" />
            <span className="orbis-control-label">Battery health</span>
          </span>
          <strong>{health !== null ? `${Number(health.toFixed(1))}%` : 'Unavailable'}</strong>
        </div>
        {health !== null ? (
          <div className="desktop-battery-health-track" aria-hidden="true">
            <span style={{ width: `${health}%` }} />
          </div>
        ) : null}
      </div>
      <dl className="desktop-battery-details">
        <div>
          <dt>Full charge capacity</dt>
          <dd>{capacity}</dd>
        </div>
        {availableNumber(battery.cycleCount) ? (
          <div>
            <dt>Charge cycles</dt>
            <dd>{battery.cycleCount}</dd>
          </div>
        ) : null}
      </dl>
      {battery.model || battery.manufacturer || (battery.batteryCount ?? 0) > 1 ? (
        <p className="desktop-battery-device">
          {[battery.manufacturer, battery.model, (battery.batteryCount ?? 0) > 1 ? `${battery.batteryCount} batteries` : null]
            .filter(Boolean)
            .join(' · ')}
        </p>
      ) : null}
    </>
  );
}

export function HostBatteryButton({ battery }: { battery: HostBattery }) {
  const [open, setOpen] = useState(false);
  const { trigger, panel, position } = usePanelPosition(open);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen} modal={false}>
      <Dialog.Trigger asChild>
        <button
          ref={trigger}
          type="button"
          className="desktop-battery-trigger"
          aria-label={`Host battery ${battery.percent}%, ${batteryStateLabel(battery).toLowerCase()}. Battery details`}
        >
          <BatteryGlyph battery={battery} />
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Content
          ref={panel}
          part="popover"
          className="orbis-dropdown-menu desktop-battery-panel"
          style={{ ...position.style, maxHeight: `calc(100dvh - ${position.taken}px - 16px)` }}
          aria-describedby={undefined}
        >
          <Dialog.Title part="popover.title" className="desktop-battery-title">
            Battery details
          </Dialog.Title>
          <BatteryDetails battery={battery} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function HostBatteryIndicator() {
  const previous = useRef<BatterySample | null>(null);
  const [now, setNow] = useState(Date.now);
  const visible = useWindowVisible();
  const streamFresh = useConnectionStore((state) => state.hostTelemetryFresh);
  const query = useQuery<HostTelemetry>({
    queryKey: hostTelemetryQueryKey,
    enabled: visible,
    queryFn: ({ signal }) => readJson(path, signal, 'Unable to read host devices'),
    staleTime: streamFresh ? telemetryFreshMs : 0,
    refetchInterval: streamFresh
      ? false
      : (query) => {
          const reading = query.state.data;
          return reading?.available ? (reading.stale ? 2000 : 60_000) : reading?.reason === 'Collecting host readings.' ? 2000 : 60_000;
        },
    refetchIntervalInBackground: false,
    retry: false,
  });
  previous.current = visibleHostBattery(query.data, query.isError, previous.current, query.dataUpdatedAt, Math.max(now, Date.now()));
  const expiresAt = previous.current ? previous.current.receivedAt + 90_001 : null;
  useEffect(() => {
    if (expiresAt === null) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  return previous.current ? <HostBatteryButton battery={previous.current.battery} /> : null;
}
