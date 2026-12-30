import { IconMoon, IconSun } from '@tabler/icons-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link, useLocation } from 'react-router';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import { useDecided } from '@/modules/themes/active-look';
import { AskBar } from './ask-bar';
import { barArrivalEvent, BarContext, type Bar, type BarPart, useBar, useMedia, type Words } from './bar-context';
import { DotDisplay, type DotPicture } from './bar-dots';
import { type BarMotion, createBarMotion } from './bar-motion';
import { BarPower } from './bar-power';
import { clockOf } from './bar-still';
import { BarTasks } from './bar-tasks';
import { BarTile } from './bar-tile';
import { BarLine, Say } from './bar-words';
import { ClusterConnection, useClusterConnection } from './cluster';
import { BatteryGlyph, batteryStateLabel, batteryWords, useHostBattery } from './host-battery';
import { OrbisUpdateNotice, useOrbisUpdateNotice } from './orbis-update-notice';
import { useDesktopPreferences } from './preferences';
import { SystemToolbar } from './system-toolbar';
import { TailscaleAccessControl } from './tailscale-control';
import { useTaskPill } from './task-pill';
import { pillWords } from './task-pill-state';
import { useTaskAttention } from './use-task-attention';
import { degrees, skyNames, useWeather } from './weather';
import './system-bar.css';

function useMinute() {
  const [now, setNow] = useState(() => new Date());
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each minute waits for the next one.
  useEffect(() => {
    const again = () => setNow(new Date());
    const timer = window.setTimeout(again, 60_000 - (Date.now() % 60_000) + 20);
    document.addEventListener('visibilitychange', again);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', again);
    };
  }, [now]);
  return now;
}

const dayOf = (now: Date) => {
  const part = (options: Intl.DateTimeFormatOptions) => now.toLocaleDateString('en-GB', options);
  const date = `${now.getDate()} ${part({ month: 'short' })}`;
  return [`${part({ weekday: 'short' })} ${date}`, date];
};

/** Now and then the weather takes the place of the time, soon after its place was chosen. */
function useWeatherTurn(place: string | undefined, free: boolean) {
  const [turn, setTurn] = useState(false);
  const known = useRef<string>(undefined);
  useEffect(() => {
    if (!place || !free) return;
    let timer = 0;
    const later = (wait: number) => {
      timer = window.setTimeout(() => {
        if (document.hidden) return later(5000);
        setTurn(true);
        timer = window.setTimeout(() => {
          setTurn(false);
          later(40_000 + Math.random() * 50_000);
        }, 8000);
      }, wait);
    };
    later(known.current === place ? 20_000 + Math.random() * 40_000 : 2500);
    known.current = place;
    return () => {
      window.clearTimeout(timer);
      setTurn(false);
    };
  }, [place, free]);
  return turn;
}

/** The dots of the bar: the time, how far a task is, or the sign of what is held. */
function BarDots({ picture, onPress, label, gone }: { picture: DotPicture | null; onPress: () => void; label: string; gone: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { dots, open } = useBar();
  const { appearance, weather: place } = useDesktopPreferences().preferences;
  const now = useMinute();
  const hour12 = appearance.timeFormat === '12h';
  const time = clockOf(now, hour12);
  const texts = open === 'clock' ? [...dayOf(now).map((day) => `${day}  ${time}`), time] : [time];
  const weather = useWeather(place);
  const turn = useWeatherTurn(weather && place ? `${place.latitude},${place.longitude}` : undefined, !picture && open === null && !gone);
  const heat = weather && place ? degrees(weather.celsius, place.unit) : '';
  const shown: DotPicture = picture ?? (turn && weather ? { texts, weather: { sky: weather.sky, day: weather.day, text: heat } } : { texts });
  const key = JSON.stringify(shown);
  const drawn = useRef(shown);
  drawn.current = shown;
  useLayoutEffect(() => {
    if (!canvas.current) return;
    const display = new DotDisplay(canvas.current);
    dots.current = display;
    display.show(drawn.current);
    const arrive = (event: Event) => display.arrive((event as CustomEvent<number>).detail);
    const reveal = () => display.replay();
    window.addEventListener(barArrivalEvent, arrive);
    window.addEventListener('orbis-startup-reveal', reveal);
    return () => {
      window.removeEventListener(barArrivalEvent, arrive);
      window.removeEventListener('orbis-startup-reveal', reveal);
      display.dispose();
      dots.current = null;
    };
  }, [dots]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: The picture is new when its text is.
  useLayoutEffect(() => dots.current?.show(shown), [key, dots]);
  return (
    <>
      <canvas ref={canvas} className="bar-dots" data-busy={picture?.fill !== undefined || undefined} />
      <button
        type="button"
        className="bar-clock"
        data-gone={gone || undefined}
        aria-label={
          label ||
          [
            now.toLocaleString(undefined, { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', hour12 }),
            weather && place && `${heat} and ${skyNames[weather.sky]} in ${place.name}`,
          ]
            .filter(Boolean)
            .join(', ')
        }
        aria-expanded={open === 'clock'}
        onClick={onPress}
      />
    </>
  );
}

export function SystemBar({ page, leaving, onLogout }: { page: string; leaving: boolean; onLogout: () => void }) {
  const { user, userSettings } = useAppContext();
  const { isLoggedIn } = useUserContext();
  const { preferences, resolvedMode, update } = useDesktopPreferences();
  const decided = useDecided();
  const location = useLocation();
  const phone = useMedia('(max-width: 760px)');
  const narrow = useMedia('(max-width: 1000px)');
  const header = useRef<HTMLElement>(null);
  const dots = useRef<DotDisplay | null>(null);
  const motion = useRef<BarMotion | null>(null);
  const [asked, setOpen] = useState<BarPart | null>(null);
  const open = phone && (asked === 'clock' || asked === 'battery') ? null : asked;
  const bar = useMemo<Bar>(() => ({ open, setOpen, phone, dots, motion }), [open, phone]);
  const attention = useTaskAttention(open === 'tasks');
  const pill = useTaskPill();
  const connection = useClusterConnection();
  const battery = useHostBattery();
  const notice = useOrbisUpdateNotice();
  const power = open === 'power';
  const dark = resolvedMode === 'dark';
  const changeMode = () => update({ mode: dark ? 'light' : 'dark' });
  const connected = connection.state === 'connected';

  const address: Words = userSettings.internalIp
    ? [{ text: `${preferences.serverName} is at`, quiet: true }, { text: userSettings.internalIp }]
    : [{ text: preferences.serverName }];
  const words = power ? address : pill ? pillWords(pill) : connected ? [{ text: page }] : [{ text: connection.label }];
  const plain = !power && !pill && connected;
  const waits = attention.pendingRequests || attention.alerts;
  const gone = {
    mode: phone || power,
    tasks: phone ? open !== 'tasks' && (power || !waits) : power,
    battery: phone || power,
    search: phone && open !== null,
    connection: phone ? open !== null : power,
    logout: phone && open === 'tasks',
    update: phone ? open !== null : power,
  };
  const small = open !== null && !phone;
  const parts = {
    mode: { 'data-gone': gone.mode || undefined },
    tasks: { 'data-gone': gone.tasks || undefined, 'data-wide': open === 'tasks' || undefined },
    battery: { 'data-gone': gone.battery || undefined },
    search: { 'data-gone': gone.search || undefined, 'data-small': small || undefined },
    connection: { 'data-gone': gone.connection || undefined },
    logout: { 'data-gone': gone.logout || undefined, 'data-wide': power || undefined },
  };
  const picture: DotPicture | null =
    pill?.tone === 'running'
      ? pill.percentage === undefined
        ? null
        : { texts: [`${Math.round(pill.percentage)}%`], fill: pill.percentage / 100 }
      : pill
        ? { sign: pill.tone === 'done' ? 'done' : 'failed', drawn: true }
        : power
          ? {}
          : null;
  const flows = pill?.tone === 'running' && pill.percentage === undefined;

  useLayoutEffect(() => {
    const element = header.current;
    if (!element) return;
    const made = createBarMotion(element, (left, right, aim) => dots.current?.bounds(left, right, aim));
    motion.current = made;
    const place = () => {
      dots.current?.resize(element.offsetWidth, element.offsetHeight);
      made.sync(true);
    };
    place();
    const sizes = new ResizeObserver(place);
    sizes.observe(element);
    void document.fonts?.ready.then(place);
    return () => {
      sizes.disconnect();
      made.dispose();
      motion.current = null;
    };
  }, []);
  // Every part says in its styles how wide it is, so each change of the bar only has to be looked at once.
  useLayoutEffect(() => motion.current?.sync());

  // biome-ignore lint/correctness/useExhaustiveDependencies: Another page closes what is open.
  useEffect(() => setOpen(null), [location.pathname]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !header.current?.contains(event.target)) setOpen(null);
    };
    const leave = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(null);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', leave);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', leave);
    };
  }, [open]);
  const toClock = useCallback(
    () => setOpen((now) => (phone || pill ? (now === 'tasks' ? null : 'tasks') : now === 'clock' ? null : 'clock')),
    [phone, pill],
  );

  return (
    <BarContext.Provider value={bar}>
      <header
        ref={header}
        className="desktop-system-bar"
        data-open={open ?? undefined}
        style={{ '--bar-rows': user.operator ? 2 : 1 } as CSSProperties}
      >
        <span className="desktop-system-material" aria-hidden="true" />
        <Link
          to="/dashboard"
          state={{ workspaceEntrance: true }}
          className="desktop-brand"
          data-bar-cell="left"
          data-gone={(phone && open !== null) || undefined}
          data-short={!plain || phone || undefined}
          aria-label="Orbis workspace"
          onClick={(event) => {
            setOpen(null);
            if (location.pathname === '/dashboard' && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) event.preventDefault();
          }}
        >
          <OrbisLogo size={28} />
          <span className="desktop-product">Orbis</span>
        </Link>
        <span
          className="desktop-current"
          aria-current={plain ? 'page' : undefined}
          data-bar-cell="left"
          data-gone={phone || (narrow && power) || undefined}
        >
          <BarLine className="desktop-current-label" words={words} />
        </span>
        <BarDots
          picture={flows ? { flows } : picture}
          label={pill ? `${pill.label}${pill.percentage === undefined ? '' : `, ${Math.round(pill.percentage)}%`}` : ''}
          gone={phone && open !== null}
          onPress={toClock}
        />
        <SystemToolbar
          parts={parts}
          actions={{
            mode: decided.has('mode') ? null : (
              <button
                type="button"
                className="desktop-mode-toggle"
                aria-label={`Switch to ${dark ? 'light' : 'dark'} mode`}
                aria-pressed={dark}
                onClick={changeMode}
              >
                {dark ? <IconSun key="sun" size={22} aria-hidden="true" /> : <IconMoon key="moon" size={22} aria-hidden="true" />}
              </button>
            ),
            tasks: <BarTasks attention={attention} pill={pill} />,
            battery: battery ? (
              <BarTile
                name="battery"
                label={`Server battery ${battery.percent}%, ${batteryStateLabel(battery).toLowerCase()}`}
                icon={<BatteryGlyph battery={battery} />}
              >
                {batteryWords(battery).map((fact) => (
                  <span key={fact.map(({ text }) => text).join(' ')} className="bar-line">
                    <Say words={fact} />
                  </span>
                ))}
              </BarTile>
            ) : null,
            search: <AskBar />,
            connection: <TailscaleAccessControl />,
            logout: (
              <BarPower
                operator={user.operator === true}
                leaving={leaving || !isLoggedIn}
                onLogout={onLogout}
                address={
                  <span className="bar-line">
                    <Say words={address} />
                  </span>
                }
                battery={battery ? <BatteryGlyph battery={battery} /> : null}
                mode={decided.has('mode') ? null : { dark, change: changeMode }}
              />
            ),
          }}
        >
          {notice ? (
            <div className="desktop-toolbar-action" data-action="update" data-bar-cell="right" data-gone={gone.update || undefined}>
              <div className="desktop-toolbar-content">
                <OrbisUpdateNotice />
              </div>
            </div>
          ) : null}
        </SystemToolbar>
        {connected ? null : <ClusterConnection />}
      </header>
    </BarContext.Provider>
  );
}
