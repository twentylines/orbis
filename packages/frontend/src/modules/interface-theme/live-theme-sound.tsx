import { endDesktopSessionEvent } from '@/components/startup/auth-session-navigation';
import { useUserContext } from '@/context/user-context';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { SoundName } from '@runtipi/common/schemas/theme/registry';
import { useLayoutEffect, useRef } from 'react';
import { useLocation } from 'react-router';
import { createBrowserSoundTransport, ThemeSoundEngine, type ThemeSounds } from './theme-sound-engine';
import { useOwnSounds } from './own-sounds';
import { claimSound, mayPlayNow } from './sound-permission';
import { publishThemeSound, subscribeThemeSound, takeEarlySounds } from './theme-sound-events';
import { useThemeSoundPreferences } from './theme-sound-preferences';

const priority: Record<SoundName, number> = {
  'session.login': 8,
  'session.logout': 8,
  'session.startup': 8,
  'session.shutdown': 8,
  'session.wake': 8,
  'dialog.error': 7,
  navigation: 7,
  'window.open': 6,
  'window.close': 6,
  'window.minimise': 6,
  'window.maximise': 6,
  'window.restore': 6,
  'notification.error': 5,
  'task.failed': 6,
  'notification.warning': 4,
  'notification.success': 4,
  'task.done': 5,
  'notification.info': 3,
  'dialog.question': 2,
  'dialog.open': 2,
  'dialog.close': 2,
  control: 1,
};

async function read(url: string, signal: AbortSignal) {
  const response = await dashboardFetch(url, {
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) throw new Error('This sound could not be read.');
  return response.arrayBuffer();
}

/** They play while the page, the session or the server that they came from goes away. */
const goodbyes: readonly SoundName[] = ['session.logout', 'session.shutdown', 'session.wake'];
const longest = 10_500;
/** A greeting that the browser refused still fits to a press this soon after it. */
const greetingTime = 3000;
const greets = (event: SoundName) => event === 'session.startup' || event === 'session.login';
let silenceLast: (() => void) | undefined;

function connect(sounds: ThemeSounds, session: AbortSignal) {
  silenceLast?.();
  const ahead = new Map<string, Promise<ArrayBuffer>>();
  const reader = async (url: string, signal: AbortSignal) => {
    const kept = await ahead.get(url)?.catch(() => undefined);
    return kept?.slice(0) ?? read(url, signal);
  };
  const engine = new ThemeSoundEngine(reader, createBrowserSoundTransport);
  engine.use(sounds);
  let unlocked = false;
  let unlocking = false;
  let inactive = false;
  let leaving = false;
  let activation = 0;
  let frame = 0;
  let pending: SoundName | null = null;
  let held: { event: SoundName; at: number } | undefined;

  const flush = () => {
    frame = 0;
    if (unlocking) return;
    const event = pending;
    pending = null;
    if (event && unlocked && (event === 'control' || claimSound(event))) {
      void engine.emit(event).then((result) => {
        if (result === 'failed') unlocked = false;
      });
    }
  };
  const queue = (event: SoundName) => {
    if (inactive || !sounds[event] || (leaving && !goodbyes.includes(event))) return;
    if (!unlocked && !unlocking) {
      if (greets(event)) held = { event, at: Date.now() };
      return;
    }
    if (!pending || priority[event] >= priority[pending]) pending = event;
    if (!frame && !unlocking) frame = requestAnimationFrame(flush);
  };
  const unlock = (pressed = false) => {
    if (inactive || unlocked || (unlocking && !pressed)) return;
    unlocking = true;
    const attempt = ++activation;
    void engine.unlock().then((granted) => {
      if (attempt !== activation) return;
      unlocking = false;
      unlocked = granted;
      if (!granted && pending && greets(pending)) held = { event: pending, at: Date.now() };
      if (!granted) pending = null;
      else if (held) {
        if (Date.now() - held.at < greetingTime) pending ??= held.event;
        held = undefined;
      }
      if (pending && !frame) frame = requestAnimationFrame(flush);
    });
  };
  const click = (event: MouseEvent) => {
    if (!event.isTrusted || event.button !== 0 || document.hidden || !(event.target instanceof Element)) return;
    unlock(true);
    if (event.target.closest('[inert], .orbis-startup-overlay, [data-theme-sound-settings]')) return;
    if (event.target.closest('button:enabled, [role="button"]:not([aria-disabled="true"]), input[type="checkbox"]:enabled, select:enabled'))
      queue('control');
  };
  const key = (event: KeyboardEvent) => {
    if (event.isTrusted && !document.hidden) unlock(true);
  };
  let playedBefore = false;
  const suspend = () => {
    activation++;
    playedBefore ||= unlocked;
    unlocked = false;
    unlocking = false;
    pending = null;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    void engine.setVisible(false);
  };
  const visibility = () => {
    if (document.hidden) suspend();
    else {
      void engine.setVisible(true);
      if (playedBefore) unlock();
    }
  };
  const unsubscribe = subscribeThemeSound(queue);
  visibility();
  document.addEventListener('click', click, true);
  document.addEventListener('keydown', key, true);
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', visibility);
  const dispose = () => {
    if (inactive) return;
    inactive = true;
    if (silenceLast === unsubscribe) silenceLast = undefined;
    suspend();
    unsubscribe();
    document.removeEventListener('click', click, true);
    document.removeEventListener('keydown', key, true);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', suspend);
    window.removeEventListener('pageshow', visibility);
    window.removeEventListener(endDesktopSessionEvent, leave);
    session.removeEventListener('abort', leave);
    engine.dispose();
  };
  /** Nothing new starts except a goodbye, and what plays comes to its end. */
  const leave = () => {
    if (leaving) return;
    leaving = true;
    document.removeEventListener('click', click, true);
    document.removeEventListener('keydown', key, true);
    window.setTimeout(dispose, longest);
  };
  silenceLast = unsubscribe;
  window.addEventListener(endDesktopSessionEvent, leave);
  session.addEventListener('abort', leave);
  const setVolume = (volume: number) => engine.setPreferences(false, volume / 100);
  return {
    leave,
    stop: dispose,
    setVolume,
    start(volume: number) {
      setVolume(volume);
      for (const event of [...goodbyes, 'session.startup'] as const) {
        const url = sounds[event];
        if (url && !ahead.has(url)) ahead.set(url, read(url, session));
      }
      for (const kept of ahead.values()) kept.catch(() => undefined);
      if (navigator.userActivation?.hasBeenActive) unlock();
      else void mayPlayNow().then((allowed) => allowed && unlock());
      for (const event of takeEarlySounds()) queue(event);
    },
  };
}

/** Plays the sounds of the look unless the account turned them off. */
export default function LiveThemeSound({ sounds: ofTheme, accountId }: { sounds: ThemeSounds | undefined; accountId: number }) {
  const { sessionAbortSignal } = useUserContext();
  const { enabled, volume } = useThemeSoundPreferences(accountId);
  const own = useOwnSounds(accountId, enabled);
  const chosen = JSON.stringify({ ...ofTheme, ...Object.fromEntries(Object.entries(own.data ?? {}).map(([event, { url }]) => [event, url])) });
  const active = enabled && volume > 0 && !own.isPending;
  const controller = useRef<ReturnType<typeof connect> | null>(null);
  const latestVolume = useRef(volume);
  const { pathname, search } = useLocation();
  const route = pathname + search;
  const previousRoute = useRef(route);
  useLayoutEffect(() => {
    latestVolume.current = volume;
    controller.current?.setVolume(volume);
  }, [volume]);
  const last = useRef<ReturnType<typeof connect> | null>(null);
  useLayoutEffect(() => {
    if (!active) last.current?.stop();
    if (!active || sessionAbortSignal.aborted) return;
    const current = connect(JSON.parse(chosen), sessionAbortSignal);
    controller.current = current;
    last.current = current;
    current.start(latestVolume.current);
    return () => {
      controller.current = null;
      current.leave();
    };
  }, [active, sessionAbortSignal, chosen]);
  useLayoutEffect(() => {
    if (previousRoute.current !== route) publishThemeSound('navigation');
    previousRoute.current = route;
  }, [route]);
  return null;
}
