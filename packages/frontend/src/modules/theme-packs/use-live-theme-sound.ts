import { endDesktopSessionEvent } from '@/components/startup/auth-session-navigation';
import { useUserContext } from '@/context/user-context';
import { publishThemeSound, subscribeThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { useThemeSoundPreferences } from '@/modules/interface-theme/theme-sound-preferences';
import type { ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import type { FrameworkSoundEventId } from '@runtipi/common/schemas/theme-framework-registry';
import { useLayoutEffect, useRef } from 'react';
import { useLocation } from 'react-router';
import { createFrameworkThemeSound } from './framework-theme-sound';

const priority: Record<FrameworkSoundEventId, number> = {
  'session.login': 8,
  'session.logout': 8,
  'navigation.change': 7,
  'window.open': 6,
  'window.close': 6,
  'window.minimize': 6,
  'window.maximize': 6,
  'notification.error': 5,
  'notification.warning': 4,
  'notification.success': 4,
  'notification.info': 3,
  'dialog.open': 2,
  'dialog.close': 2,
  'control.activate': 1,
};
const routeActions = new Set([
  'navigation.home',
  'navigation.apps',
  'navigation.store',
  'navigation.monitor',
  'navigation.updates',
  'navigation.settings',
]);

function connectSound(theme: ThemeFrameworkDocument, session: AbortSignal) {
  const engine = createFrameworkThemeSound(theme);
  const events = new Set(theme.sounds.filter(({ asset, gain }) => asset && gain > 0).map(({ event }) => event));
  let unlocked = false;
  let unlocking = false;
  let inactive = false;
  let activation = 0;
  let frame = 0;
  let pending: FrameworkSoundEventId | null = null;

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
  const queue = (event: FrameworkSoundEventId) => {
    if (inactive || (!unlocked && !unlocking) || !events.has(event)) return;
    if (!pending || priority[event] >= priority[pending]) pending = event;
    if (!frame && !unlocking) frame = requestAnimationFrame(flush);
  };
  const click = (event: MouseEvent) => {
    if (!event.isTrusted || event.button !== 0 || window.document.hidden || !(event.target instanceof Element)) return;
    if (event.target.closest('[data-theme-sound-preview], [data-theme-sound-settings], [inert], .orbis-startup-overlay')) return;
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
    const control = event.target.closest(
      'button:enabled, [role="button"]:not([aria-disabled="true"]), input[type="checkbox"]:enabled, select:enabled',
    );
    if (control && !routeActions.has(control.getAttribute('data-framework-action') ?? '')) queue('control.activate');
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
    if (window.document.hidden) suspend();
    else void engine.setVisible(true);
  };
  const unsubscribe = subscribeThemeSound(queue);
  visibility();
  window.document.addEventListener('click', click, true);
  window.document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', visibility);
  const dispose = () => {
    if (inactive) return;
    inactive = true;
    suspend();
    unsubscribe();
    window.document.removeEventListener('click', click, true);
    window.document.removeEventListener('visibilitychange', visibility);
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

export function useLiveThemeSound(theme: ThemeFrameworkDocument, ready: boolean, accountId: number) {
  const { sessionAbortSignal } = useUserContext();
  const { enabled, volume } = useThemeSoundPreferences(accountId);
  const active = ready && enabled && volume > 0 && theme.sounds.some(({ asset, gain }) => asset && gain > 0);
  const controller = useRef<ReturnType<typeof connectSound> | null>(null);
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
    const current = connectSound(theme, sessionAbortSignal);
    controller.current = current;
    current.setVolume(latestVolume.current);
    return () => {
      controller.current = null;
      current.dispose();
    };
  }, [active, sessionAbortSignal, theme]);
  useLayoutEffect(() => {
    if (previousRoute.current !== route) publishThemeSound('navigation.change');
    previousRoute.current = route;
  }, [route]);
}
