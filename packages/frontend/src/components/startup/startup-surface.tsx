import { WallpaperLayer } from '@/desktop/wallpaper-layer';
import { resolveWallpaperKey } from '@/desktop/wallpaper-presets';
import { ResetSky } from './reset-sky';
import { StartupMark } from './startup-mark';
import { RecoveryProgressBar } from '@/components/recovery-progress/recovery-progress';
import './orbit-sky.css';
import { InterstellarBackdrop } from './interstellar-backdrop';
import { useSessionWallpaperInk } from './session-wallpaper-ink';
import { formationProgress } from './dot-formation';
import { useBodyMark } from '@/lib/body-mark';
import {
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from 'react';
import { readCachedAppearance, appearanceCacheEvent, type CachedAppearance } from '@/desktop/appearance-cache';
import { readServerAppearance, serverAppearanceSnapshot, subscribeServerAppearance } from '@/desktop/restore-readiness';
import { globe } from './globe';
import { isLoggingOff } from '@/desktop/session-motion';
import { createPortal } from 'react-dom';
import { useResolvedColourMode } from '@/desktop/colour-mode';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { contractSessionMorph, settleSessionMorphViewport, type SessionMorph } from './session-morph';
import { waitForStartupWallpaper } from './wallpaper-ready';
import { readResetStartupPhase, resetElapsed, resetStartupBootstrap, resetStartupPhaseServerSnapshot, subscribeResetStartup } from './reset-startup';
import { useOwnTheme } from '@/modules/themes/active-look';
import { useFirstScreenIsUp } from '@/modules/themes/first-screen/use-first-screen';
import './startup-space.css';
import './session-morph.css';

const resetTitle = 'Inducing amnesia';
const screens = {
  startup: { whole: { part: 'startup' }, icon: { part: 'startup.icon' }, title: { part: 'startup.title' }, text: { part: 'startup.text' } },
  shutdown: { whole: { part: 'shutdown' }, icon: { part: 'shutdown.icon' }, title: { part: 'shutdown.title' }, text: { part: 'shutdown.text' } },
};
const viewportGutterProperty = '--orbis-startup-viewport-gutter';

export const startupViewportBootstrap = `${resetStartupBootstrap};try{const k='orbis-update-arrival',t=Number(sessionStorage.getItem(k));sessionStorage.removeItem(k);if(t>0&&t<=Date.now()&&Date.now()-t<15000)document.documentElement.dataset.orbisUpdateArrival='true'}catch{};try{const k='orbis-wake-arrival',[t,y,z,a,b,g,h,l]=(sessionStorage.getItem(k)??'').split(' '),r=document.documentElement;sessionStorage.removeItem(k);if(b&&Date.now()-t<15000){const s={star:y+'px',words:z+'px',scene:'url('+a+')',text:'url('+b+')',reach:g,sink:h,roll:l};for(const n in s)r.style.setProperty('--wake-'+n,s[n]);r.dataset.orbisWakeArrival='true';setTimeout(()=>{delete r.dataset.orbisWakeArrival;for(const n in s)r.style.removeProperty('--wake-'+n)},1400)}}catch{};requestAnimationFrame(()=>document.documentElement.style.setProperty('${viewportGutterProperty}',Math.max(0,window.innerWidth-document.documentElement.clientWidth)+'px'));
`;

export function StartupSurface({
  ref,
  appearance,
  loggingOff = false,
  signingIn = false,
  label,
  status,
  overlay = false,
  revealing = false,
  completing = false,
  opening = false,
  initial = false,
  freshAppearance = false,
  setupSpace = false,
  landing = false,
  workspaceEntrance = false,
  morph = null,
  attention = false,
  expandingAuth = false,
  resetLabel,
  progress,
  formationOwner,
  children,
}: {
  ref?: Ref<HTMLDivElement>;
  /** Standalone recovery can skip the dashboard wallpaper and session cache with null. */
  appearance?: CachedAppearance | null;
  loggingOff?: boolean;
  signingIn?: boolean;
  label?: string;
  status?: { title: string; message: string };
  overlay?: boolean;
  revealing?: boolean;
  completing?: boolean;
  opening?: boolean;
  initial?: boolean;
  freshAppearance?: boolean;
  setupSpace?: boolean;
  landing?: boolean;
  workspaceEntrance?: boolean;
  morph?: SessionMorph | null;
  attention?: boolean;
  expandingAuth?: boolean;
  resetLabel?: string;
  progress?: number;
  formationOwner?: object;
  children?: ReactNode;
}) {
  const resetPhase = useSyncExternalStore(subscribeResetStartup, readResetStartupPhase, resetStartupPhaseServerSnapshot);
  const resetting = resetPhase !== null;
  const elapsed = useMemo(() => (resetPhase === 'accepted' ? resetElapsed() : 0), [resetPhase]);
  const titleId = useId();
  setupSpace = setupSpace || resetting;
  label ??= resetting ? 'Resetting preferences' : undefined;
  status ??=
    resetPhase === 'accepted'
      ? { title: 'Resetting preferences', message: 'Waiting for the server to respond.' }
      : resetPhase === 'handoff'
        ? { title: 'Starting Orbis', message: 'Your reset is complete. Preparing a fresh setup.' }
        : undefined;
  const surface = useRef<HTMLDivElement>(null);
  const galaxy = useRef<HTMLDivElement>(null);
  const [morphVisible, setMorphVisible] = useState(!morph);
  useLayoutEffect(() => setMorphVisible(!morph), [morph]);
  useImperativeHandle(ref, () => surface.current as HTMLDivElement, []);
  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    let previous = '';
    const align = () => {
      const viewportGutter = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
      const gutter = Math.max(0, element.offsetWidth - element.clientWidth);
      const next = `${gutter}:${viewportGutter}`;
      if (next === previous) return;
      previous = next;
      element.style.setProperty('--orbis-startup-scrollbar', `${gutter}px`);
      element.style.setProperty(viewportGutterProperty, `${viewportGutter}px`);
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(element);
    const content = element.querySelector('.orbis-startup-content');
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, []);
  const [cached, setCached] = useState<CachedAppearance | null>(null);
  const [resumingLogout, setResumingLogout] = useState(false);
  const standalone = appearance === null;
  useLayoutEffect(() => {
    if (standalone) return;
    setCached(readCachedAppearance());
    setResumingLogout(isLoggingOff());
    const changed = () => setCached(readCachedAppearance());
    window.addEventListener(appearanceCacheEvent, changed);
    return () => window.removeEventListener(appearanceCacheEvent, changed);
  }, [standalone]);
  const serverAppearance = useSyncExternalStore(subscribeServerAppearance, readServerAppearance, serverAppearanceSnapshot);
  const fresh = freshAppearance || (typeof document !== 'undefined' && document.documentElement.dataset.orbisFreshAppearance === 'restore');
  // The card, circle and wallpaper are one captured scene. Keep its palette
  // with it until the ready destination is revealed by the same crossfade.
  const captured = signingIn ? morph?.appearance : undefined;
  const current = standalone ? null : (captured?.choice ?? appearance ?? (fresh || setupSpace ? (serverAppearance ?? cached) : cached));
  const mode = useResolvedColourMode(current?.mode ?? 'system');
  useBodyMark('orbis-theme', Boolean(current));
  useSessionWallpaperInk(surface, Boolean(morph || signingIn || loggingOff || resumingLogout));
  useLayoutEffect(() => {
    if (!morph || !surface.current || !galaxy.current || morph.cancelled) return;
    const element = galaxy.current;
    setMorphVisible(true);
    let releaseBackdrop: () => void = () => undefined;
    const backdropReady = new Promise<void>((resolve) => {
      releaseBackdrop = resolve;
    });
    const stopWaiting = waitForStartupWallpaper(surface.current, releaseBackdrop);
    contractSessionMorph(morph, element, prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low', backdropReady);
    return () => {
      stopWaiting();
      releaseBackdrop();
    };
  }, [morph]);
  useLayoutEffect(() => {
    if (!morph || expandingAuth) return;
    const resized = () => {
      if (galaxy.current) settleSessionMorphViewport(morph, galaxy.current);
    };
    window.addEventListener('resize', resized);
    window.visualViewport?.addEventListener('resize', resized);
    return () => {
      window.removeEventListener('resize', resized);
      window.visualViewport?.removeEventListener('resize', resized);
    };
  }, [morph, expandingAuth]);
  const needsDetail = attention || Boolean(children);
  // Nobody sees what stands behind the first screen of a theme, so it is not loaded either.
  const isBehind = useFirstScreenIsUp();
  const themed = Boolean(useOwnTheme()) || isBehind;
  const workspaceSpace = !morph && !setupSpace && !loggingOff && !resumingLogout && !status && !needsDetail && progress === undefined;
  const round = !themed && !signingIn && (workspaceSpace || (attention && !morph && !setupSpace && !loggingOff && !resumingLogout));
  const night = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!round || !night.current) return;
    const ball = globe();
    if (ball) ball.place(night.current);
    else night.current.dataset.globe = 'plain';
  }, [round]);
  useLayoutEffect(() => {
    const [ball, element] = [round && needsDetail ? globe() : null, galaxy.current];
    if (!ball || !element) return;
    // The words stand under the ball.
    const float = () => {
      const { x, y, width } = element.getBoundingClientRect();
      ball.float({ x: x + width / 2, y: y + width / 2, r: width * 0.42 });
    };
    float();
    // The box takes a moment to become as small as it stays.
    const observer = new ResizeObserver(float);
    observer.observe(element);
    window.addEventListener('resize', float);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', float);
      ball.float(null);
    };
  }, [round, needsDetail]);
  const scanning = !morph && !loggingOff && !resumingLogout && !signingIn && !needsDetail && progress === undefined;
  const percentage = formationProgress(progress);
  const title =
    resetting && !needsDetail
      ? resetTitle
      : ((needsDetail ? (label ?? status?.title) : (status?.title ?? label)) ??
        (loggingOff || resumingLogout ? 'Logging off' : signingIn ? 'Signing in' : setupSpace ? 'Preparing Orbis' : 'Loading your workspace'));
  const message =
    status?.message ??
    (setupSpace
      ? 'Getting your choices ready for Home.'
      : loggingOff || resumingLogout
        ? 'Closing this session safely.'
        : 'Preparing your workspace and wallpaper.');
  const screen = loggingOff || resumingLogout ? screens.shutdown : screens.startup;
  const content = (
    <div
      ref={surface}
      {...screen.whole}
      className={`orbis-startup orbis-startup-redesigned orbis-startup-loading-space${morph ? ' orbis-startup-session' : ''}${current ? ' orbis-theme' : ''}${setupSpace ? ' orbis-startup-setup-space' : ''}${loggingOff ? ' orbis-logout-surface' : signingIn ? ' orbis-login-surface' : ''}${overlay ? ' orbis-startup-overlay' : ''}`}
      data-session-state={loggingOff || resumingLogout ? 'logging-out' : signingIn ? 'signing-in' : status ? 'updating' : 'loading'}
      data-themed={themed || undefined}
      data-workspace-space={workspaceSpace || undefined}
      data-round={round || undefined}
      data-centered-loading={!needsDetail || undefined}
      data-landing={landing || undefined}
      data-workspace-entrance={workspaceEntrance || undefined}
      data-expanding-auth={expandingAuth || undefined}
      data-morph-ready={morphVisible || undefined}
      data-reset-ready={resetting || undefined}
      data-revealing={revealing || undefined}
      data-completing={completing || undefined}
      data-opening={opening || undefined}
      data-initial-startup={initial || undefined}
      style={
        morph
          ? ({
              ...captured?.colours,
              '--orbis-session-background': morph.background,
              '--orbis-session-shade': morph.shade,
              '--orbis-session-dim': morph.dim,
            } as CSSProperties)
          : resetPhase === 'accepted'
            ? ({ '--reset-delay': `-${elapsed}ms` } as CSSProperties)
            : fresh && !serverAppearance
              ? { backgroundImage: 'none' }
              : undefined
      }
      aria-live="polite"
      aria-busy="true"
      data-desktop-mode={current ? mode : undefined}
      data-desktop-preset={current?.preset}
      data-desktop-wallpaper={current ? resolveWallpaperKey(current) : undefined}
    >
      {themed ? null : morph?.backdrop ? (
        <div part="wallpaper" className="desktop-wallpaper-layer" data-wallpaper-state="ready" aria-hidden="true">
          <img src={morph.backdrop.src} alt="" decoding="async" style={{ ...morph.backdrop.style, opacity: 1 } as CSSProperties} />
          <div className="desktop-wallpaper-shade" />
          <div className="desktop-wallpaper-dim" />
        </div>
      ) : (!setupSpace || landing || morph) && current ? (
        <WallpaperLayer choice={current} />
      ) : null}
      {themed ? null : resetting && !needsDetail && !morph ? (
        resetPhase === 'accepted' && <ResetSky elapsed={elapsed} />
      ) : morph || resetting ? null : round ? (
        // React leaves alone what stands in an element with markup of its own. The ball is drawn there before React is loaded.
        <div
          ref={night}
          className="orbis-interstellar orbit-sky"
          data-globe=""
          aria-hidden="true"
          suppressHydrationWarning
          // biome-ignore lint/security/noDangerouslySetInnerHtml: Nothing is written into it.
          dangerouslySetInnerHTML={{ __html: '' }}
        />
      ) : (
        <InterstellarBackdrop variant={setupSpace ? 'nebula' : 'ambient'} />
      )}
      <div className="orbis-startup-content">
        <div
          ref={galaxy}
          {...(round && needsDetail ? screen.icon : undefined)}
          className="orbis-session-galaxy"
          style={
            morph
              ? { position: 'fixed', left: morph.from.left, top: morph.from.top, width: morph.from.width, height: morph.from.height, opacity: 0 }
              : undefined
          }
          aria-hidden="true"
        >
          {resetting || themed || round ? null : (
            <StartupMark
              {...screen.icon}
              ready={morphVisible}
              label={title}
              formationOwner={morph ?? formationOwner}
              assemble={!morph && !resetting && !status && !needsDetail && progress === undefined}
              variant={morph ? 'session' : 'workspace'}
            />
          )}
        </div>
        <div className="orbis-startup-copy">
          <h1 {...screen.title} className={`orbis-startup-title${round && !needsDetail ? ' visually-hidden' : ''}`} id={titleId}>
            <span className="orbis-startup-message-loading">{title}</span>
            <span className="orbis-startup-message-reset">{resetTitle}</span>
          </h1>
          {(scanning && !round) || progress !== undefined ? (
            <div className={percentage === undefined ? 'orbis-startup-scan' : 'orbis-startup-progress-meter'}>
              <RecoveryProgressBar label={title} percentage={percentage} variant={percentage === undefined ? 'scan' : 'bar'} />
              {percentage !== undefined ? <span aria-hidden="true">{Math.floor(percentage)}%</span> : null}
            </div>
          ) : null}
          {resetting && !needsDetail ? (
            <output {...screen.text} className="orbis-reset-step">
              {resetLabel ?? (resetPhase === 'handoff' ? 'Preparing setup' : '')}
            </output>
          ) : null}
          {needsDetail ? (
            <p {...screen.text} className="orbis-startup-detail">
              {message}
            </p>
          ) : null}
        </div>
        {children ? <div className="orbis-startup-actions">{children}</div> : null}
      </div>
    </div>
  );
  return overlay && !initial && typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
