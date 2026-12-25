import { endDesktopSessionEvent } from '@/components/startup/auth-session-navigation';
import { useUserContext } from '@/context/user-context';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { SoundName } from '@runtipi/common/schemas/theme/registry';
import { useLayoutEffect, useRef } from 'react';
import { useLocation } from 'react-router';
import { createBrowserSoundTransport, ThemeSoundEngine, type ThemeSounds } from './theme-sound-engine';
import { publishThemeSound, subscribeThemeSound } from './theme-sound-events';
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
  'task.failed': 5,
  'notification.warning': 4,
  'notification.success': 4,
  'task.done': 4,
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

function connect(sounds: ThemeSounds, session: AbortSignal) {
  const engine = new ThemeSoundEngine(read, createBrowserSoundTransport);
  engine.use(sounds);
  let unlocked = false;
  let unlocking = false;
  let inactive = false;
  let activation = 0;
  let frame = 0;
  let pending: SoundName | null = null;

  const flush = () => {
    frame = 0;
    if (unlocking) return;
    const event = pending;
    pending = null;
    if (event && unlocked) {
      void engine.emit(event).then((result) => {
        if (result === 'failed') unlocked = false;
      });
    }
  };
  const queue = (event: SoundName) => {
    if (inactive || (!unlocked && !unlocking) || !sounds[event]) return;
    if (!pending || priority[event] >= priority[pending]) pending = event;
    if (!frame && !unlocking) frame = requestAnimationFrame(flush);
  };
  const click = (event: MouseEvent) => {
    if (!event.isTrusted || event.button !== 0 || document.hidden || !(event.target instanceof Element)) return;
    if (event.target.closest('[data-theme-sound-settings], [inert], .orbis-startup-overlay')) return;
    if (!unlocked && !unlocking) {
      unlocking = true;
      const attempt = ++activation;
      void engine.unlock().then((granted) => {
        if (attempt !== activation) return;
        unlocking = false;
        unlocked = granted;
        if (pending && !frame) frame = requestAnimationFrame(flush);
      });
    }
    if (event.target.closest('button:enabled, [role="button"]:not([aria-disabled="true"]), input[type="checkbox"]:enabled, select:enabled'))
      queue('control');
  };
  const suspend = () => {
    activation++;
    unlocked = false;
    unlocking = false;
    pending = null;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    void engine.setVisible(false);
  };
  const visibility = () => {
    if (document.hidden) suspend();
    else void engine.setVisible(true);
  };
  const unsubscribe = subscribeThemeSound(queue);
  visibility();
  document.addEventListener('click', click, true);
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', visibility);
  const dispose = () => {
    if (inactive) return;
    inactive = true;
    suspend();
    unsubscribe();
    document.removeEventListener('click', click, true);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', suspend);
    window.removeEventListener('pageshow', visibility);
    window.removeEventListener(endDesktopSessionEvent, dispose);
    session.removeEventListener('abort', dispose);
    engine.dispose();
  };
  window.addEventListener(endDesktopSessionEvent, dispose);
  session.addEventListener('abort', dispose);
  return { dispose, setVolume: (volume: number) => engine.setPreferences(false, volume / 100) };
}

/** Plays the sounds of the look for an account that asked for them. Browsers allow none before the first click. */
export default function LiveThemeSound({ sounds, accountId }: { sounds: ThemeSounds; accountId: number }) {
  const { sessionAbortSignal } = useUserContext();
  const { enabled, volume } = useThemeSoundPreferences(accountId);
  const active = enabled && volume > 0;
  const controller = useRef<ReturnType<typeof connect> | null>(null);
  const latestVolume = useRef(volume);
  const { pathname, search } = useLocation();
  const route = pathname + search;
  const previousRoute = useRef(route);
  useLayoutEffect(() => {
    latestVolume.current = volume;
    controller.current?.setVolume(volume);
  }, [volume]);
  useLayoutEffect(() => {
    if (!active || sessionAbortSignal.aborted) return;
    const current = connect(sounds, sessionAbortSignal);
    controller.current = current;
    current.setVolume(latestVolume.current);
    return () => {
      controller.current = null;
      current.dispose();
    };
  }, [active, sessionAbortSignal, sounds]);
  useLayoutEffect(() => {
    if (previousRoute.current !== route) publishThemeSound('navigation');
    previousRoute.current = route;
  }, [route]);
  return null;
}
