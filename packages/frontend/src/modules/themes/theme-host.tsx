import { useEffect, useLayoutEffect, useRef, useState, type PropsWithChildren } from 'react';
import { useStartupAppearanceReady, useStartupComplete } from '@/components/startup/startup-boundary';
import { useUserContext } from '@/context/user-context';
import { PageArrangementsContext } from '@/desktop/page-modules';
import { useDesktopPreferences } from '@/desktop/preferences';
import { currentLook, endLookSession, setLook, staysPlain, useLook, type Who } from './active-look';
import { expectsTheme, firstChoice, knowsTheme, readChoice } from './theme-choice';

/** A start waits this long for a theme. Then the look of Orbis is there. */
const patience = 2500;
const readAgain = 30_000;
const none = {};
const loader = () => import('./loader/theme-loader');

/** Decides which look is shown. Without a theme it asks one small question and loads nothing else. */
export function ThemeHost({ children }: PropsWithChildren) {
  const { isLoggedIn, sessionEpoch } = useUserContext();
  const who: Who = isLoggedIn ? 'mine' : 'sign-in';
  const look = useLook();
  const started = useStartupComplete();
  const startedNow = useRef(started);
  startedNow.current = started;
  const [settled, setSettled] = useState<object | null>(null);
  const [expected, setExpected] = useState({ session: sessionEpoch, value: expectsTheme(who) || knowsTheme(who) });
  if (expected.session !== sessionEpoch) setExpected({ session: sessionEpoch, value: expectsTheme(who) });
  const held = (expected.value || (staysPlain(who) && look?.theme !== undefined)) && settled !== sessionEpoch;
  useStartupAppearanceReady(!held);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let late = false;
    const settle = () => {
      if (!signal.aborted) setSettled(sessionEpoch);
    };
    if (staysPlain(who)) {
      if (currentLook()?.theme) {
        void loader().then(({ hideTheme }) => {
          if (signal.aborted) return;
          hideTheme();
          settle();
        });
      } else settle();
      return () => {
        controller.abort();
        endLookSession();
      };
    }
    if (!expected.value && currentLook()?.theme)
      void loader().then(({ hideTheme }) => {
        if (!signal.aborted) hideTheme();
      });
    const timer = window.setTimeout(() => {
      late = true;
      settle();
    }, patience);
    void (async () => {
      try {
        const choice = await firstChoice(who, signal);
        if (choice.look || choice.problem || currentLook()?.theme) {
          const { startTheme } = await loader();
          await startTheme(choice, { who, signal, late: () => late || startedNow.current });
        }
      } catch (error) {
        if (!signal.aborted && expected.value) (await loader().catch(() => null))?.reportFailedStart(error);
      } finally {
        window.clearTimeout(timer);
        settle();
      }
    })();
    return () => {
      controller.abort();
      endLookSession();
      window.clearTimeout(timer);
    };
  }, [who, sessionEpoch, expected.value]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Another session has another choice.
  useEffect(() => {
    let last = Date.now();
    let reading = false;
    const controller = new AbortController();
    const follow = async () => {
      if (document.visibilityState !== 'visible' || staysPlain(who) || reading || Date.now() - last < readAgain) return;
      reading = true;
      last = Date.now();
      try {
        const choice = await readChoice(who, controller.signal);
        if (controller.signal.aborted || (!choice.look && !currentLook()?.theme)) return;
        await (await loader()).followChoice(choice, { who, signal: controller.signal });
      } catch {
        // The look on the screen is complete in this tab. The next visit asks again.
      } finally {
        reading = false;
      }
    };
    window.addEventListener('focus', follow);
    document.addEventListener('visibilitychange', follow);
    return () => {
      controller.abort();
      window.removeEventListener('focus', follow);
      document.removeEventListener('visibilitychange', follow);
    };
  }, [who, sessionEpoch]);

  const { mode } = useDesktopPreferences().preferences;
  const lastMode = useRef(mode);
  useEffect(() => {
    if (lastMode.current === mode) return;
    lastMode.current = mode;
    const shown = currentLook();
    if (who === 'mine' && shown?.theme?.mode) void loader().then(({ followMode }) => followMode());
  }, [mode, who]);

  useEffect(() => {
    if (look?.theme && started) void loader().then(({ finishStart }) => finishStart());
  }, [look, started]);
  useEffect(
    () => () => {
      if (currentLook()?.theme) void loader().then(({ hideTheme }) => hideTheme());
      setLook(null);
    },
    [],
  );

  return <PageArrangementsContext.Provider value={look?.theme?.pages ?? none}>{held ? null : children}</PageArrangementsContext.Provider>;
}
