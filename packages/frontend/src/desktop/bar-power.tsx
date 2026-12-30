import { IconLogout, IconMoon, IconPower, IconRefresh, IconSun, IconZzz } from '@tabler/icons-react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import toast from 'react-hot-toast';
import { endOrbis } from '@/modules/themes/session/end-orbis';
import { useBar } from './bar-context';
import { BarTile } from './bar-tile';
import { hostRequest } from './core-update-api';
import { serverRestartQueryKey, type ServerRestartStatus } from './host-update-watch';
import { prefersReducedMotion } from './motion-setting';
import { frameSeconds, mix, Spring } from './spring';

const endings = [
  { sign: 'suspend', name: 'Suspend', verb: 'suspend', now: 'Suspending', Icon: IconZzz },
  { sign: 'restart', name: 'Restart', verb: 'restart', now: 'Restarting', Icon: IconRefresh },
  { sign: 'poweroff', name: 'Shut down', verb: 'shut down', now: 'Shutting down', Icon: IconPower },
] as const;
type Ending = (typeof endings)[number]['sign'];
const holdTime = 1.05;
const gap = 4;
const roomForWords = 196;
const sentinel = (question: string) => window.location.assign(`/recovery/#${question}`);

function useEndServer() {
  const client = useQueryClient();
  return async (ending: Ending) => {
    if (ending === 'suspend') return endOrbis('suspend-orbis', () => sentinel('suspend'));
    if (ending === 'poweroff') return sentinel('shutdown');
    const { planId } = await hostRequest<{ planId: string }>('restart/plan', {});
    const { jobId } = await hostRequest<{ jobId: string }>('restart/apply', { planId });
    client.setQueryData<ServerRestartStatus>(serverRestartQueryKey, {
      available: true,
      job: { id: jobId, state: 'restarting', createdAt: Date.now() / 1000, message: 'Orbis will reopen automatically.' },
    });
    await client.invalidateQueries({ queryKey: serverRestartQueryKey });
  };
}

/** Each of them wants to be held. The held one takes the room of the others, and the dots of the bar draw its sign. */
function HoldButtons({ hint }: { hint: ReactNode }) {
  const { dots, setOpen } = useBar();
  const end = useEndServer();
  const row = useRef<HTMLDivElement>(null);
  const hinted = useRef<HTMLSpanElement>(null);
  const [ended, setEnded] = useState<Ending>();
  const held = useRef<{ index: number; share: number; done: boolean }>(undefined);
  const widths = useRef(endings.map(() => new Spring(0, 300, 20)));
  const frame = useRef(0);

  const lay = (snap: boolean) => {
    const box = row.current;
    if (!box) return;
    const whole = box.clientWidth;
    const own = (whole - gap * (endings.length - 1)) / endings.length;
    const { index = -1, share = 0 } = held.current ?? {};
    const grown = share * share * (3 - 2 * share);
    const rest = ((whole - gap * (endings.length - 1) - own) / (endings.length - 1)) * (1 - grown);
    widths.current.forEach((spring, at) => {
      spring.target = index < 0 ? own : at === index ? mix(own, whole - gap * (endings.length - 1), grown) : rest;
      if (snap) spring.snap();
    });
  };
  const paint = () => {
    const box = row.current;
    if (!box) return;
    const { index = -1, share = 0 } = held.current ?? {};
    const grown = share * share * (3 - 2 * share);
    let left = 0;
    [...box.children].forEach((button, at) => {
      if (!(button instanceof HTMLElement)) return;
      const width = Math.max(0, widths.current[at]?.value ?? 0);
      button.style.width = `${width.toFixed(2)}px`;
      button.style.transform = `translateX(${left.toFixed(2)}px)`;
      button.style.opacity = index < 0 || at === index ? '' : Math.max(0, 1 - grown * 2.6).toFixed(3);
      button.toggleAttribute('data-words', at === index && width > roomForWords);
      left += width + gap;
    });
  };
  const run = useRef<() => void>(() => undefined);
  run.current = () => {
    if (frame.current) return;
    let last = performance.now();
    const tick = (now: number) => {
      const seconds = frameSeconds(now, last);
      last = now;
      const hold = held.current;
      const still = prefersReducedMotion();
      let busy = false;
      if (hold && !hold.done) {
        hold.share = Math.min(1, hold.share + seconds / holdTime);
        busy = true;
        dots.current?.show({ free: true, sign: endings[hold.index]?.sign, part: Math.min(1, hold.share * 1.08) });
        if (hold.share >= 1) {
          hold.done = true;
          finish(hold.index);
        }
      }
      lay(Boolean(hold));
      for (const spring of widths.current) busy = spring.step(seconds, still) || busy;
      paint();
      frame.current = busy ? requestAnimationFrame(tick) : 0;
    };
    frame.current = requestAnimationFrame(tick);
  };
  const finish = (index: number) => {
    const ending = endings[index];
    if (!ending) return;
    setEnded(ending.sign);
    // It goes out like an old screen: a line, a point, nothing.
    const display = dots.current;
    display?.show({ free: true, sign: 'line' });
    window.setTimeout(() => display?.show({ free: true, sign: 'point' }), 230);
    window.setTimeout(() => display?.show({}), 420);
    end(ending.sign).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : 'The server did not answer.');
      setOpen(null);
    });
  };
  const start = (index: number) => {
    if (held.current) return;
    held.current = { index, share: 0, done: false };
    row.current?.children[index]?.setAttribute('data-held', '');
    run.current();
  };
  const stop = (index: number) => {
    const hold = held.current;
    if (!hold || hold.done || hold.index !== index) return;
    held.current = undefined;
    row.current?.children[index]?.removeAttribute('data-held');
    dots.current?.show({});
    if (hold.share < 0.22 && !prefersReducedMotion())
      hinted.current?.animate([{ scale: 1 }, { scale: 1.16, color: 'var(--desktop-chrome-ink)', offset: 0.35 }, { scale: 1 }], {
        duration: 620,
        easing: 'cubic-bezier(.3, 1.7, .45, 1)',
      });
    run.current();
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: What it calls only reads refs.
  useLayoutEffect(() => {
    const box = row.current;
    if (!box) return;
    const place = () => {
      if (held.current) return;
      lay(true);
      paint();
    };
    place();
    const sizes = new ResizeObserver(place);
    sizes.observe(box);
    return () => {
      sizes.disconnect();
      cancelAnimationFrame(frame.current);
    };
  }, []);
  return (
    <>
      <span ref={hinted} className="bar-hint">
        {hint}
      </span>
      <div ref={row} className="bar-hold">
        {endings.map(({ sign, name, verb, now, Icon }, index) => (
          <button
            key={sign}
            type="button"
            className="bar-action"
            aria-label={`Hold to ${verb}`}
            onPointerDown={(event) => {
              if (event.button) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              start(index);
            }}
            onPointerUp={() => stop(index)}
            onPointerCancel={() => stop(index)}
            onKeyDown={(event) => {
              if ((event.key !== 'Enter' && event.key !== ' ') || event.repeat) return;
              event.preventDefault();
              start(index);
            }}
            onKeyUp={() => stop(index)}
            onBlur={() => stop(index)}
            onContextMenu={(event) => event.preventDefault()}
          >
            <span className="bar-hold-name">
              <Icon size={19} aria-hidden="true" />
              {name}
            </span>
            <span className="bar-hold-words" aria-hidden="true">
              {ended === sign ? (
                <b>{now}</b>
              ) : (
                <>
                  Keep holding to <b>{verb}</b>
                </>
              )}
            </span>
          </button>
        ))}
      </div>
      <output className="visually-hidden">{ended ? endings.find(({ sign }) => sign === ended)?.now : ''}</output>
    </>
  );
}

export function BarPower({
  operator,
  leaving,
  onLogout,
  address,
  battery,
  mode,
}: {
  operator: boolean;
  leaving: boolean;
  onLogout: () => void;
  address: ReactNode;
  battery: ReactNode;
  mode: { dark: boolean; change: () => void } | null;
}) {
  const { open, phone } = useBar();
  const opened = open === 'power';
  // The buttons start anew each time, so nothing stays held.
  const [visit, setVisit] = useState(0);
  useEffect(() => {
    if (opened) setVisit((now) => now + 1);
  }, [opened]);
  const logout = (
    <button type="button" className="bar-action" disabled={leaving} onClick={onLogout}>
      {phone ? <IconLogout size={19} aria-hidden="true" /> : null}
      Log out
    </button>
  );
  const holds = operator ? <HoldButtons key={visit} hint={phone ? 'Hold' : 'Hold to'} /> : null;
  if (!phone)
    return (
      <BarTile name="power" label="Power and log out" icon={<IconPower size={22} aria-hidden="true" />}>
        {holds}
        {logout}
      </BarTile>
    );
  return (
    <>
      <BarTile name="power" label="Power and log out" icon={<IconPower size={22} aria-hidden="true" />}>
        {address}
        {battery}
      </BarTile>
      <div className="bar-sheet" data-open={opened || undefined} inert={!opened || undefined}>
        {holds ? <div className="bar-sheet-row">{holds}</div> : null}
        <div className="bar-sheet-row">
          {mode ? (
            <button type="button" className="bar-action" onClick={mode.change}>
              {mode.dark ? <IconSun size={19} aria-hidden="true" /> : <IconMoon size={19} aria-hidden="true" />}
              {mode.dark ? 'Light' : 'Dark'}
            </button>
          ) : null}
          {logout}
        </div>
      </div>
    </>
  );
}
