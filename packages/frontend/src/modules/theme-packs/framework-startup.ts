import { useStartupAppearanceReady } from '@/components/startup/startup-boundary';
import { useCallback, useLayoutEffect, useState } from 'react';

export const frameworkAppearanceSelected = 'orbis-framework-appearance-selected';
const themeStartupBudget = 2500;

type Outcome = { session: object; state: 'ready' | 'timed-out' };

export function useFrameworkStartup(session: object, waitingForTheme: boolean) {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const state = outcome?.session === session ? outcome.state : undefined;
  const pending = waitingForTheme && state === undefined;
  useStartupAppearanceReady(!pending);

  const ready = useCallback(() => {
    setOutcome((previous) => (previous?.session === session ? previous : { session, state: 'ready' }));
  }, [session]);
  const retry = useCallback(() => setOutcome({ session, state: 'ready' }), [session]);

  useLayoutEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => {
      setOutcome((previous) => (previous?.session === session ? previous : { session, state: 'timed-out' }));
    }, themeStartupBudget);
    return () => window.clearTimeout(timer);
  }, [pending, session]);

  useLayoutEffect(() => {
    if (state !== 'timed-out') return;
    window.addEventListener(frameworkAppearanceSelected, retry);
    return () => window.removeEventListener(frameworkAppearanceSelected, retry);
  }, [state, retry]);

  return { ready, retry, timedOut: state === 'timed-out' };
}
