import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type PropsWithChildren } from 'react';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { useOperationStartup } from './operation-startup';
import { StartupSurface } from './startup-surface';
import { waitForStartupWallpaper, waitForStartupWallpapers } from './wallpaper-ready';
import { transitionSessionAppearance } from './session-appearance';
import { waitForWorkspaceReady } from './workspace-ready';
import { startupPhaseDelay, waitForSignInDot, waitForStartupFormation, workspaceLandingDuration } from './startup-timing';
import { useThemeApplyStartup } from '@/modules/theme-packs/use-theme-apply-startup';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { ThemeApplyCover } from '@/modules/theme-packs/theme-apply-cover';
import { showSetupSpace } from './sign-in-onboarding';
import { completeResetStartup, readResetStartupPhase } from './reset-startup';
import { rememberLogout } from '@/desktop/session-motion';
import { beginSessionMorph, expandSessionMorph, type SessionMorph } from './session-morph';

const StartupCompleteContext = createContext(false);
export const useStartupComplete = () => useContext(StartupCompleteContext);

const ReadyContext = createContext<(ready: boolean) => void>(() => undefined);
const AppearanceReadyContext = createContext<(ready: boolean) => void>(() => undefined);
type SessionTransition = 'signing-in' | 'logging-out' | 'creating-account' | 'preparing-orbis';
const SessionContext = createContext<{
  begin: (transition?: SessionTransition, firstSetup?: boolean, setupStage?: string) => void;
  setSetupStage: (stage: string) => void;
  finish: () => Promise<void>;
  setFirstSetup: (value: boolean) => void;
}>({
  begin: () => undefined,
  setSetupStage: () => undefined,
  finish: async () => undefined,
  setFirstSetup: () => undefined,
});
export const useStartupSession = () => useContext(SessionContext);

export function useStartupReady(ready: boolean) {
  const setReady = useContext(ReadyContext);
  useLayoutEffect(() => setReady(ready), [ready, setReady]);
}

export function useStartupAppearanceReady(ready: boolean) {
  const setReady = useContext(AppearanceReadyContext);
  useLayoutEffect(() => {
    setReady(ready);
    return () => setReady(true);
  }, [ready, setReady]);
}

export function StartupBoundary({
  children,
  verifiedArrival = false,
  pendingScene,
}: PropsWithChildren<{ verifiedArrival?: boolean; pendingScene?: 'workspace' | 'setup' }>) {
  const [ready, setReady] = useState(false);
  const [appearanceReady, setAppearanceReady] = useState(true);
  const themeHandoff = useThemeApplyStartup();
  const operationBoot = useOperationStartup();
  const [phase, setPhase] = useState<'loading' | 'circle' | 'finishing' | 'revealing' | 'complete'>('loading');
  const surface = useRef<HTMLDivElement>(null);
  const setupFormationOwner = useRef<object>({});
  const workspaceFormationOwner = useRef<object>(typeof document === 'undefined' ? {} : document);
  const [morph, setMorph] = useState<SessionMorph | null>(null);
  const morphRef = useRef<SessionMorph | null>(null);
  const [authDestination, setAuthDestination] = useState<HTMLElement | null>(null);
  const [homeLanding, setHomeLanding] = useState(false);
  const [workspaceEntrance, setWorkspaceEntrance] = useState(false);
  const readinessResuming = useRef(false);
  const [authExpansion, setAuthExpansion] = useState(false);
  const expansionRun = useRef(0);
  const expansionController = useRef<AbortController | null>(null);
  const restoreAuth = useRef<(() => void) | null>(null);
  const [sessionTransition, setSessionTransition] = useState<SessionTransition | null>(null);
  const creatingAccount = sessionTransition === 'creating-account';
  const transitionRef = useRef<SessionTransition | null>(null);
  transitionRef.current = sessionTransition;
  const [sessionPending, setSessionPending] = useState(false);
  const [firstSetup, setFirstSetup] = useState(false);
  const [setupStage, setSetupStage] = useState('Preparing Orbis');
  const [workspaceSlow, setWorkspaceSlow] = useState(false);
  const workspacePrepared = useRef(false);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const finished = useRef<Array<() => void>>([]);
  const begin = useCallback((transition: SessionTransition = 'signing-in', firstSetup?: boolean, stage?: string) => {
    readinessResuming.current = false;
    expansionController.current?.abort();
    expansionController.current = null;
    restoreAuth.current?.();
    restoreAuth.current = null;
    const nextMorph = transition === 'signing-in' || transition === 'logging-out' ? beginSessionMorph(transition) : null;
    morphRef.current = nextMorph;
    setMorph(nextMorph);
    setAuthExpansion(false);
    setWorkspaceSlow(false);
    setWorkspaceEntrance(false);
    expansionRun.current++;
    transitionRef.current = transition;
    if (transition === 'creating-account') setSetupStage('Starting Orbis');
    if (transition === 'preparing-orbis') {
      setupFormationOwner.current = {};
      setSetupStage(stage ?? 'Preparing Orbis');
    }
    if (firstSetup !== undefined) setFirstSetup(firstSetup);
    setSessionTransition(transition);
    setSessionPending(true);
    setPhase('loading');
  }, []);
  const finish = useCallback(() => {
    setSessionPending(false);
    if (morphRef.current?.cancelled) {
      setPhase('complete');
      return Promise.resolve();
    }
    if (phaseRef.current === 'complete') return Promise.resolve();
    return new Promise<void>((resolve) => finished.current.push(resolve));
  }, []);
  const reportFirstSetup = useCallback((value: boolean) => {
    if (transitionRef.current !== 'signing-in' && transitionRef.current !== 'preparing-orbis') setFirstSetup(value);
  }, []);
  const session = useMemo(() => ({ begin, finish, setFirstSetup: reportFirstSetup, setSetupStage }), [begin, finish, reportFirstSetup]);

  // A stalled first route or session request can leave the loader mounted
  // before any workspace exists. Only a verified, retired update can retry.
  // The fresh document has no update receipt, so it cannot repeat this retry.
  const returning = verifiedArrival && (operationBoot.operation === 'update' || operationBoot.operation === 'downgrade');
  useEffect(() => {
    if (!returning || phase !== 'loading' || sessionTransition) return;
    const timer = window.setTimeout(() => {
      if (!workspacePrepared.current) window.location.replace('/dashboard');
    }, 15000);
    return () => window.clearTimeout(timer);
  }, [returning, phase, sessionTransition]);

  useEffect(() => {
    if (!creatingAccount || sessionPending || ready) return;
    // Only change the label if setup is still loading. Never delay its reveal for this message.
    const timer = window.setTimeout(() => setSetupStage('Preparing setup'), 500);
    return () => window.clearTimeout(timer);
  }, [creatingAccount, sessionPending, ready]);

  useLayoutEffect(() => {
    if (!ready && phase === 'complete') {
      readinessResuming.current = true;
      setPhase('loading');
    }
  }, [ready, phase]);
  useLayoutEffect(() => {
    const changed = () => setAuthDestination(document.querySelector<HTMLElement>('.desktop-auth:not(.desktop-auth-setup)'));
    window.addEventListener('orbis-auth-card-ready', changed);
    return () => {
      window.removeEventListener('orbis-auth-card-ready', changed);
      expansionRun.current++;
      expansionController.current?.abort();
      expansionController.current = null;
      restoreAuth.current?.();
      morphRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    if (!ready || !appearanceReady || sessionPending || themeHandoff.pending || phase !== 'loading') return;
    const authTarget = authDestination?.isConnected ? authDestination : document.querySelector<HTMLElement>('.desktop-auth:not(.desktop-auth-setup)');
    const desktopTarget = document.querySelector<HTMLElement>('.desktop');
    const guestTarget = desktopTarget?.classList.contains('desktop-guest');
    const homeTarget = Boolean(guestTarget || desktopTarget?.querySelector('.desktop-view-home'));
    const reduced = prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low';
    const ordinaryHome =
      homeTarget &&
      !firstSetup &&
      !themeHandoff.active &&
      !operationBoot.operation &&
      sessionTransition !== 'logging-out' &&
      sessionTransition !== 'preparing-orbis';
    const ordinaryLogin =
      authTarget &&
      !desktopTarget &&
      window.location.pathname === '/login' &&
      !sessionTransition &&
      !firstSetup &&
      !themeHandoff.active &&
      !operationBoot.operation;
    const tileEntrance = ordinaryHome && !reduced;
    if (
      morph &&
      !morph.cancelled &&
      (sessionTransition === 'logging-out' ? !authTarget && !guestTarget : !desktopTarget && !document.querySelector('.desktop-auth-setup'))
    )
      return;
    let timer: number | undefined;
    let stopFormation: (() => void) | undefined;
    const reveal = () => {
      setWorkspaceSlow(false);
      setWorkspaceEntrance(tileEntrance);
      setHomeLanding(sessionTransition === 'preparing-orbis' || Boolean(document.querySelector('.desktop-view-home, .desktop-guest')));
      if (sessionTransition === 'preparing-orbis') {
        setPhase('circle');
        return;
      }
      const shell = surface.current?.querySelector<HTMLElement>('.orbis-session-galaxy');
      if (!tileEntrance && morph && authTarget && shell && !morph.cancelled) {
        setAuthExpansion(true);
        setPhase('finishing');
        document.documentElement.dataset.orbisSessionMorph = 'expanding-auth';
        window.dispatchEvent(new Event('orbis-startup-reveal'));
        const run = ++expansionRun.current;
        const controller = new AbortController();
        expansionController.current = controller;
        void expandSessionMorph(
          shell,
          authTarget,
          prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low',
          controller.signal,
        ).then((restore) => {
          if (run === expansionRun.current) {
            restoreAuth.current = restore ?? null;
            setPhase('complete');
          } else restore?.();
        });
        return;
      }
      if (sessionTransition === 'creating-account') setPhase('revealing');
      else if (tileEntrance) setPhase(morph && !morph.cancelled ? 'finishing' : 'revealing');
      else timer = window.setTimeout(() => setPhase('finishing'), 0);
    };
    const finishLoading = () => {
      if (readinessResuming.current) {
        setWorkspaceSlow(false);
        setPhase('complete');
      } else if (!tileEntrance && !morph && !reduced) stopFormation = waitForStartupFormation(surface.current, reveal);
      else reveal();
    };
    const appearanceTransition = new AbortController();
    let wallpapersReady = Boolean(ordinaryLogin);
    let workspaceReady = false;
    let finishing = false;
    const finishWhenReady = () => {
      if (!wallpapersReady || !workspaceReady || finishing || appearanceTransition.signal.aborted) return;
      finishing = true;
      workspacePrepared.current = true;
      finishLoading();
    };
    const markWallpaperReady = () => {
      wallpapersReady = true;
      finishWhenReady();
    };
    const homeWallpaperReady = () => {
      const shell = surface.current?.querySelector<HTMLElement>('.orbis-session-galaxy');
      if (morph && !morph.cancelled && sessionTransition === 'signing-in' && shell && desktopTarget) {
        void transitionSessionAppearance(shell, desktopTarget, reduced, appearanceTransition.signal).then(markWallpaperReady, markWallpaperReady);
      } else markWallpaperReady();
    };
    const targets = [surface.current, desktopTarget, authTarget].filter((target): target is HTMLElement => Boolean(target));
    const stopWaiting = ordinaryLogin
      ? undefined
      : ordinaryHome && desktopTarget
        ? waitForStartupWallpaper(desktopTarget, homeWallpaperReady)
        : waitForStartupWallpapers(targets, markWallpaperReady, returning ? 1500 : undefined);
    const stopWorkspace = waitForWorkspaceReady(
      desktopTarget,
      () => {
        workspaceReady = true;
        finishWhenReady();
      },
      () => setWorkspaceSlow(true),
    );
    return () => {
      workspacePrepared.current = false;
      appearanceTransition.abort();
      stopWaiting?.();
      stopWorkspace();
      stopFormation?.();
      window.clearTimeout(timer);
    };
  }, [
    ready,
    appearanceReady,
    sessionPending,
    phase,
    themeHandoff.pending,
    themeHandoff.active,
    operationBoot.operation,
    returning,
    morph,
    sessionTransition,
    authDestination,
    firstSetup,
  ]);

  useEffect(() => {
    if (phase !== 'circle' && phase !== 'finishing' && phase !== 'revealing') return;
    if (!ready) return;
    if (authExpansion) return;
    const reduced = prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low';
    const advance = () => setPhase(phase === 'circle' ? 'finishing' : phase === 'finishing' ? 'revealing' : 'complete');
    if (phase === 'finishing' && workspaceEntrance && !reduced) return waitForSignInDot(surface.current, advance);
    const timer = window.setTimeout(
      advance,
      phase === 'revealing' && workspaceEntrance
        ? workspaceLandingDuration
        : startupPhaseDelay(phase, homeLanding, reduced, readResetStartupPhase() === 'handoff'),
    );
    return () => window.clearTimeout(timer);
  }, [phase, ready, homeLanding, authExpansion, workspaceEntrance]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (phase === 'revealing' && homeLanding && !prefersReducedMotion() && root.dataset.orbisEffects !== 'low')
      root.dataset.orbisStartupLanding = 'true';
    else delete root.dataset.orbisStartupLanding;
  }, [phase, homeLanding]);
  useLayoutEffect(() => {
    if (phase === 'revealing') window.dispatchEvent(new Event('orbis-startup-reveal'));
  }, [phase]);
  useLayoutEffect(() => {
    if (phase === 'revealing' && sessionTransition === 'signing-in') publishThemeSound('session.login');
  }, [phase, sessionTransition]);
  useLayoutEffect(() => {
    if (phase === 'complete') {
      completeResetStartup();
      rememberLogout(false);
      restoreAuth.current?.();
      restoreAuth.current = null;
      morphRef.current?.cancel();
      morphRef.current = null;
      setMorph(null);
      setAuthExpansion(false);
      setSessionTransition(null);
      setWorkspaceEntrance(false);
      themeHandoff.complete();
      operationBoot.complete();
      for (const resolve of finished.current.splice(0)) resolve();
    }
  }, [phase, themeHandoff.complete, operationBoot.complete]);
  useLayoutEffect(
    () => () => {
      delete document.documentElement.dataset.orbisStartupLanding;
    },
    [],
  );

  return (
    <SessionContext.Provider value={session}>
      <StartupCompleteContext.Provider value={phase === 'complete'}>
        <ReadyContext.Provider value={setReady}>
          <AppearanceReadyContext.Provider value={setAppearanceReady}>{children}</AppearanceReadyContext.Provider>
          {themeHandoff.pending ? (
            <ThemeApplyCover
              label="Loading your theme…"
              error={themeHandoff.error ? 'Your theme could not be confirmed. Retry or cancel to return to the workspace.' : undefined}
              onRetry={themeHandoff.retry}
              onCancel={themeHandoff.cancel}
            />
          ) : null}
          {phase === 'complete' ? null : (
            <StartupSurface
              ref={surface}
              overlay={!pendingScene}
              initial
              freshAppearance={operationBoot.operation === 'restore'}
              setupSpace={
                pendingScene === 'setup' ||
                creatingAccount ||
                sessionTransition === 'preparing-orbis' ||
                showSetupSpace(firstSetup, sessionTransition, operationBoot.operation, themeHandoff.active)
              }
              textOnly={creatingAccount}
              prepareWallpaper={sessionTransition === 'preparing-orbis'}
              landing={homeLanding}
              workspaceEntrance={workspaceEntrance}
              morph={morph}
              firstBoot={sessionTransition === 'preparing-orbis' && phase === 'loading'}
              setupSigningIn={sessionTransition === 'preparing-orbis' && phase !== 'loading'}
              formationOwner={sessionTransition === 'preparing-orbis' ? setupFormationOwner.current : workspaceFormationOwner.current}
              expandingAuth={authExpansion}
              signingIn={sessionTransition === 'signing-in'}
              loggingOff={sessionTransition === 'logging-out'}
              label={creatingAccount || sessionTransition === 'preparing-orbis' ? setupStage : undefined}
              attention={workspaceSlow}
              status={
                workspaceSlow
                  ? { title: 'Your workspace could not finish loading', message: 'Check the connection and try again.' }
                  : themeHandoff.active && !themeHandoff.pending
                    ? { title: 'Loading theme…', message: 'Preparing your workspace.' }
                    : undefined
              }
              completing={phase !== 'loading'}
              revealing={phase === 'revealing'}
            >
              {workspaceSlow ? (
                <button type="button" className="orbis-startup-return" onClick={() => window.location.reload()}>
                  Retry
                </button>
              ) : null}
            </StartupSurface>
          )}
        </ReadyContext.Provider>
      </StartupCompleteContext.Provider>
    </SessionContext.Provider>
  );
}
