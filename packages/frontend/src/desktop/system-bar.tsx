import { IconMoon, IconSun } from '@tabler/icons-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link, useLocation } from 'react-router';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import { useDecided } from '@/modules/themes/active-look';
import { AskBar } from './ask-bar';
import { BarDots, clockTexts, pictureOf } from './bar-clock';
import { BarContext, type Bar, type BarPart, useMedia, type Words } from './bar-context';
import { type DotDisplay, roomFor } from './bar-dots';
import { type BarMotion, createBarMotion } from './bar-motion';
import { BarPower } from './bar-power';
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
import './system-bar.css';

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
  const [searching, setSearching] = useState(false);
  /** The open part for which the search field has to get smaller. */
  const [crowded, setCrowded] = useState<BarPart | null>(null);
  const bar = useMemo<Bar>(() => ({ open, setOpen, phone, searching, setSearching, dots, motion }), [open, phone, searching]);
  const attention = useTaskAttention(open === 'tasks');
  const task = useTaskPill();
  /** Somebody would rather see the time. How it ends is shown all the same. */
  const [away, setAway] = useState(false);
  if (away && !task) setAway(false);
  const pill = away && !phone && task?.tone === 'running' ? null : task;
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
  const way = power ? null : pill;
  // It fades away with the words that stood on it.
  const led = useRef(way);
  if (way) led.current = way;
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
  const small = open !== null && !phone && crowded === open;
  const parts = {
    mode: { 'data-gone': gone.mode || undefined },
    tasks: { 'data-gone': gone.tasks || undefined, 'data-wide': open === 'tasks' || undefined },
    battery: { 'data-gone': gone.battery || undefined },
    search: { 'data-gone': gone.search || undefined, 'data-small': small || undefined },
    connection: { 'data-gone': gone.connection || undefined },
    logout: { 'data-gone': gone.logout || undefined, 'data-wide': power || undefined },
  };
  const picture = pill ? pictureOf(pill) : power ? {} : null;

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
  const hour12 = preferences.appearance.timeFormat === '12h';
  useLayoutEffect(() => {
    if (!open || phone) return setCrowded(null);
    const least = open === 'clock' ? roomFor(clockTexts(new Date(), hour12)[1] ?? '') : 24;
    if (motion.current?.isCrowded(least)) setCrowded(open);
  }, [open, phone, hour12]);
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
  const toClock = useCallback(() => {
    if (phone) return setOpen((now) => (now === 'tasks' ? null : 'tasks'));
    if (task?.tone !== 'running') return setOpen((now) => (now === 'clock' ? null : 'clock'));
    setOpen(null);
    setAway((now) => !now);
  }, [phone, task?.tone]);

  return (
    <BarContext.Provider value={bar}>
      <header
        ref={header}
        part="topbar"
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
          data-way={way ? '' : undefined}
        >
          {led.current ? (
            <Link
              to={led.current.to}
              className="bar-way"
              data-away={way ? undefined : ''}
              inert={way === null || undefined}
              aria-label={`${led.current.label}, open`}
              onClick={() => setOpen(null)}
            />
          ) : null}
          <BarLine className="desktop-current-label" words={words} />
        </span>
        <BarDots
          picture={picture}
          label={
            pill
              ? `${pill.label}${pill.percentage === undefined ? '' : `, ${Math.round(pill.percentage)}%`}${phone || pill.tone !== 'running' ? '' : ', show the time'}`
              : task && !phone
                ? `${task.label}, show how far it is`
                : ''
          }
          gone={phone && open !== null}
          onPress={toClock}
        />
        <SystemToolbar
          parts={parts}
          actions={{
            mode: decided.has('mode') ? null : (
              <button
                type="button"
                part="topbar.item"
                className="desktop-mode-toggle"
                aria-label={`Switch to ${dark ? 'light' : 'dark'} mode`}
                aria-pressed={dark}
                onClick={changeMode}
              >
                {dark ? <IconSun key="sun" size={22} aria-hidden="true" /> : <IconMoon key="moon" size={22} aria-hidden="true" />}
              </button>
            ),
            tasks: <BarTasks attention={attention} pill={task} away={task !== pill} />,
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
