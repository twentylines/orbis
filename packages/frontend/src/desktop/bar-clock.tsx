import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { barArrivalEvent, BarContext, type Bar, type BarPart, useBar } from './bar-context';
import { DotDisplay, type DotPicture } from './bar-dots';
import type { BarMotion } from './bar-motion';
import { clockOf } from './bar-still';
import { useDesktopPreferences } from './preferences';
import { useTaskPill } from './task-pill';
import { degrees, skyNames, useWeather } from './weather';

type Pill = NonNullable<ReturnType<typeof useTaskPill>>;
/** A task as dots: how far it is, that it goes on, or how it ended. */
export function pictureOf({ tone, percentage }: Pick<Pill, 'tone' | 'percentage'>): DotPicture {
  if (tone !== 'running') return { sign: tone === 'done' ? 'done' : 'failed', drawn: true };
  return percentage === undefined ? { flows: true } : { texts: [`${Math.round(percentage)}%`], fill: percentage / 100 };
}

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

/** What the dots say when somebody asks for the day. The first one that has room is shown. */
export const clockTexts = (now: Date, hour12: boolean) => [...dayOf(now).map((day) => `${day}  ${clockOf(now, hour12)}`), clockOf(now, hour12)];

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
export function BarDots({ picture, onPress, label, gone }: { picture: DotPicture | null; onPress: () => void; label: string; gone: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { dots, open, searching } = useBar();
  const { appearance, weather: place } = useDesktopPreferences().preferences;
  const now = useMinute();
  const hour12 = appearance.timeFormat === '12h';
  const time = clockOf(now, hour12);
  const texts = searching ? [] : open === 'clock' ? clockTexts(now, hour12) : [time];
  const weather = useWeather(place);
  const turn = useWeatherTurn(
    weather && place ? `${place.latitude},${place.longitude}` : undefined,
    !picture && open === null && !gone && !searching,
  );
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
      <canvas ref={canvas} className="bar-dots" />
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

/** The dots alone, as large as what is around them. A theme puts them into a bar of its own. */
export function ClockDots() {
  const place = useRef<HTMLSpanElement>(null);
  const dots = useRef<DotDisplay | null>(null);
  const motion = useRef<BarMotion | null>(null);
  const [open, setOpen] = useState<BarPart | null>(null);
  const [searching, setSearching] = useState(false);
  const bar = useMemo<Bar>(() => ({ open, setOpen, phone: false, searching, setSearching, dots, motion }), [open, searching]);
  const navigate = useNavigate();
  const pill = useTaskPill();
  useLayoutEffect(() => {
    const element = place.current;
    if (!element) return;
    const fit = () => {
      const { offsetWidth: width, offsetHeight: height } = element;
      dots.current?.resize(width, height);
      dots.current?.bounds(0, width);
    };
    fit();
    const sizes = new ResizeObserver(fit);
    sizes.observe(element);
    return () => sizes.disconnect();
  }, []);
  return (
    <BarContext value={bar}>
      <span ref={place} className="bar-dots-place">
        <BarDots
          picture={pill ? pictureOf(pill) : null}
          label={pill ? `${pill.label}${pill.percentage === undefined ? '' : `, ${Math.round(pill.percentage)}%`}` : ''}
          gone={false}
          onPress={() => (pill ? void navigate('/tasks') : setOpen((now) => (now ? null : 'clock')))}
        />
      </span>
    </BarContext>
  );
}
