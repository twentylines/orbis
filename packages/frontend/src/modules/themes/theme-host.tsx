import { useEffect, useLayoutEffect, useRef, useState, type PropsWithChildren } from 'react';
import { useStartupAppearanceReady, useStartupComplete } from '@/components/startup/startup-boundary';
import { QuestionFormContext } from '@/components/ui/Dialog/question-form';
import { useUserContext } from '@/context/user-context';
import { PageArrangementsContext } from '@/desktop/page-modules';
import { useDesktopPreferences } from '@/desktop/preferences';
import { currentLook, endLookSession, setLook, staysPlain, useLook, type Who } from './active-look';
import { dropEmptyScreen, firstScreenIsDrawn } from './first-screen/first-screen';
import {
  afterCover,
  coverSession,
  goodbyePlayed,
  greet,
  keepAfterCover,
  rememberCoverPerson,
  takeArrival,
  takeRestarted,
} from './session/session-cover';
import { expectsTheme, firstChoice, knowsTheme, onChoiceElsewhere, readChoice } from './theme-choice';

/** A start waits this long for a theme. Then the look of Orbis is there. */
const patience = () => (firstScreenIsDrawn() ? 20_000 : 2500);
const readAgain = 30_000;
/** Themes are updated shortly after Orbis itself, when this page is already open again. */
const followsUpdate = 2 * 60_000;
const none = {};
/** Somebody is signing in already. Another look would take away what they wrote. */
const begun = () =>
  [...document.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"], [type="hidden"])')].some(({ value }) => value !== '');
const loader = () => import('./loader/theme-loader');

/** Decides which look is shown. Without a theme it asks one small question and loads nothing else. */
export function ThemeHost({ children }: PropsWithChildren) {
  const { isLoggedIn, sessionEpoch } = useUserContext();
  const who: Who = isLoggedIn ? 'mine' : 'sign-in';
  const look = useLook();
  const started = useStartupComplete();
  const isSignedIn = useRef(isLoggedIn);
  const startedNow = useRef(started);
  startedNow.current = started;
  const [settled, setSettled] = useState<object | null>(null);
  // After signing in or out the look before stays until the next one is known, so neither shows the look of Orbis in between.
  const isExpected = () => ({
    session: sessionEpoch,
    who,
    value: expectsTheme(who) || knowsTheme(who) || Boolean(look?.theme),
  });
  const [expected, setExpected] = useState(isExpected);
  if (expected.session !== sessionEpoch || expected.who !== who) setExpected(isExpected());
  const held = (expected.value || (staysPlain(who) && look?.theme !== undefined)) && settled !== sessionEpoch;
  useStartupAppearanceReady(!held);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let late = false;
    const settle = () => {
      if (signal.aborted) return;
      if (!currentLook()?.theme) dropEmptyScreen();
      setSettled(sessionEpoch);
    };
    let timer: number | undefined;
    const begin = async () => {
      if (staysPlain(who)) {
        if (currentLook()?.theme) {
          const { hideTheme } = await loader();
          if (signal.aborted) return;
          hideTheme();
        }
        return settle();
      }
      if (!expected.value && currentLook()?.theme)
        void loader().then(({ hideTheme }) => {
          if (!signal.aborted) hideTheme();
        });
      timer = window.setTimeout(() => {
        late = true;
        if (expected.value && currentLook()?.theme) void loader().then(({ hideTheme }) => !signal.aborted && hideTheme());
        settle();
      }, patience());
      try {
        const choice = await firstChoice(who, signal);
        if (choice.look || choice.problem || currentLook()?.theme) {
          const { startTheme } = await loader();
          await startTheme(choice, { who, signal, late: () => late || (!expected.value && startedNow.current && (who === 'mine' || begun())) });
        }
      } catch (error) {
        if (!signal.aborted && expected.value) (await loader().catch(() => null))?.reportFailedStart(error);
      } finally {
        window.clearTimeout(timer);
        settle();
      }
    };
    // The look of the session that just ended says goodbye first.
    const goodbye = who === 'sign-in' ? goodbyePlayed() : undefined;
    if (goodbye)
      void goodbye.then(() => {
        if (!signal.aborted) void begin();
      });
    else void begin();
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
    const read = async (now: boolean) => {
      if (staysPlain(who) || reading || (!now && (document.visibilityState !== 'visible' || Date.now() - last < readAgain))) return;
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
    const follow = () => void read(false);
    const stop = onChoiceElsewhere(() => void read(true));
    window.addEventListener('focus', follow);
    document.addEventListener('visibilitychange', follow);
    const once = window.setTimeout(() => {
      if (currentLook()?.theme) follow();
    }, followsUpdate);
    return () => {
      controller.abort();
      stop();
      window.clearTimeout(once);
      window.removeEventListener('focus', follow);
      document.removeEventListener('visibilitychange', follow);
    };
  }, [who, sessionEpoch]);

  const { mode, serverName } = useDesktopPreferences().preferences;
  useLayoutEffect(() => rememberCoverPerson({ server: serverName }), [serverName]);
  const lastMode = useRef(mode);
  useEffect(() => {
    if (lastMode.current === mode) return;
    lastMode.current = mode;
    const shown = currentLook();
    if (who === 'mine' && shown?.theme)
      void loader().then(({ followMode, renewFirstScreen }) => (shown.theme?.mode ? followMode() : renewFirstScreen()));
  }, [mode, who]);

  useEffect(() => {
    if (look?.theme && started) void loader().then(({ finishStart }) => finishStart());
  }, [look, started]);
  useEffect(() => {
    if (started && isLoggedIn) greet(Boolean(currentLook()?.theme));
  }, [started, isLoggedIn]);
  useLayoutEffect(() => {
    const arrival = takeArrival();
    if (!arrival || !isSignedIn.current) return;
    return coverSession({
      template: 'startup',
      ...arrival,
      step: 'Loading your workspace',
      afterRestart: arrival.reason !== 'logon' && takeRestarted(),
    });
  }, []);
  useEffect(() => {
    keepAfterCover();
    return () =>
      afterCover(() => {
        if (currentLook()?.theme) void loader().then(({ hideTheme }) => hideTheme());
        setLook(null);
      });
  }, []);

  return (
    <PageArrangementsContext.Provider value={look?.theme?.pages ?? none}>
      <QuestionFormContext.Provider value={look?.theme?.questions ?? null}>{held ? null : children}</QuestionFormContext.Provider>
    </PageArrangementsContext.Provider>
  );
}
