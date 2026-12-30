import {
  IconArrowsMaximize,
  IconArrowsMinimize,
  IconArrowsMove,
  IconAlertTriangle,
  IconExternalLink,
  IconLayoutColumns,
  IconLayoutSidebar,
  IconLayoutSidebarRight,
  IconMinus,
  IconResize,
  IconSettings,
  IconWindow,
  IconHelp,
  IconX,
} from '@tabler/icons-react';
import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { getAppOptions } from '@/api-client/@tanstack/react-query.gen';
import { AppLogo } from '@/components/app-logo/app-logo';
import { Button } from '@/components/ui/Button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/DropdownMenu/DropdownMenu';
import { isComposingInput } from '@/lib/keyboard-input';
import type { DesktopWindowBounds } from '@runtipi/common/schemas';
import { useAppWindowGeometry } from './app-window-geometry';
import { canSplitAppWindows, splitAppBounds, type AppWindowMode, type ResizeEdge } from './app-window-layout';
import type { AppWindow as WindowState } from './app-window-state';
import type { WindowArea } from './window-geometry';
import { prefersReducedMotion, themeMoves } from './motion-setting';
import { dockMotionDuration, sectionMotionTiming } from './section-motion-geometry';
import { useAppEmbedding, useAppEmbeddingAlternatives } from './app-embedding';
import { useDesktopPreferences } from './preferences';
import { appDestinations } from './app-destinations';
import { usePlatformAccess } from './platform-access-context';
import {
  appAddress,
  appEmbeddingBoundary,
  appEmbeddingWarning,
  compatibleAppAlternative,
  shouldOfferAppWindowRecovery,
  type AppEmbeddingCheck,
} from './app-opening';
import { useWindowVisible } from './window-visibility';
import { discardThen } from './open-pages';
import { reloadAppEvent } from './app-launch-event';
import { useStackedWindow } from './window-stack';
import { appFlyoutAnchor, placeAppWindowFlyout, type AppFlyoutPoint, type AppFlyoutPosition } from './app-window-flyout';
import { appMinimizeCrossfade } from './app-window-transition';

const loadSettings = () => import('./app-window-settings');
const InitialSettings = lazy(loadSettings);

export function WindowSettings(props: React.ComponentProps<typeof InitialSettings>) {
  const [Settings, setSettings] = useState(() => InitialSettings);
  return (
    <ErrorBoundary
      onReset={() => setSettings(() => lazy(loadSettings))}
      fallbackRender={({ resetErrorBoundary }) => (
        <div part="notice" data-level="error" role="alert">
          <p part="notice.text">App settings could not be loaded.</p>
          <Button onClick={resetErrorBoundary}>Retry</Button>
        </div>
      )}
    >
      <Suspense fallback={<output part="loading">Loading app settings…</output>}>
        <Settings {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

const edges: ResizeEdge[] = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'];
const edgeNames = { n: 'top', ne: 'top right', e: 'right', se: 'bottom right', s: 'bottom', sw: 'bottom left', w: 'left', nw: 'top left' };
const rectStyle = (box: DesktopWindowBounds) => ({ left: box.x, top: box.y, width: box.width, height: box.height });

function useWindowFlyout(open: boolean, frame: HTMLElement | null, button: HTMLElement | null, anchor: AppFlyoutPoint | null) {
  const [content, attach] = useState<HTMLElement | null>(null);
  const [position, setPosition] = useState<(AppFlyoutPosition & { alignOffset: number; sideOffset: number }) | null>(null);
  useLayoutEffect(() => {
    if (!open || !content || !frame || !button) return;
    const measure = () => {
      const bounds = frame.getBoundingClientRect();
      const trigger = button.getBoundingClientRect();
      const origin = anchor ?? appFlyoutAnchor(null, bounds, trigger);
      const next = placeAppWindowFlyout(bounds, origin, { width: content.offsetWidth, height: content.offsetHeight });
      const value = { ...next, alignOffset: bounds.left + next.left - trigger.left, sideOffset: bounds.top + next.top - trigger.bottom };
      setPosition((previous) => (JSON.stringify(previous) === JSON.stringify(value) ? previous : value));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    observer.observe(content);
    observer.observe(button);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [open, content, frame, button, anchor]);
  return { attach, position };
}

export function AppWindow({
  item,
  area,
  ratio,
  active: chosen,
  desktop,
  serverName,
  internalIp,
  localDomain,
  sslPort,
  saved,
  origin,
  originOpacity,
  trayReady,
  trayTarget,
  trayElement,
  onPlace,
  onDetachChange,
  onFocus,
  onMinimize,
  onMinimized,
  onClose,
  onRemoved,
  onAddressChange,
  onTab,
  onSave,
}: {
  item: WindowState;
  area: WindowArea;
  ratio: number;
  active: boolean;
  desktop: boolean;
  serverName: string;
  internalIp?: string;
  localDomain?: string;
  sslPort?: number;
  saved?: DesktopWindowBounds;
  origin?: DOMRect;
  originOpacity?: number;
  trayReady: boolean;
  trayTarget: () => DOMRect | undefined;
  trayElement: () => HTMLElement | undefined;
  onPlace: (mode: AppWindowMode) => void;
  onDetachChange: (detached: boolean) => void;
  onFocus: () => void;
  onMinimize: () => void;
  onMinimized: () => void;
  onClose: () => void;
  onRemoved: () => void;
  onAddressChange?: (url: string) => void;
  onTab: () => void;
  onSave: (bounds: DesktopWindowBounds) => void;
}) {
  const { request, status, mode } = item;
  const { active, zIndex, raise } = useStackedWindow(`app:${request.urn}`, chosen, status === 'visible');
  const boundary = appEmbeddingBoundary(request.launchUrl, window.location.origin);
  const blocked = Boolean(boundary);
  const titleId = useId();
  const helpId = useId();
  const panel = useRef<HTMLDialogElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const layoutButton = useRef<HTMLButtonElement>(null);
  const helpButton = useRef<HTMLButtonElement>(null);
  const settingsClose = useRef<HTMLButtonElement>(null);
  const settingsHeading = useRef<HTMLHeadingElement>(null);
  const placementFrom = useRef<DOMRect | null>(null);
  const flightAnimation = useRef<Animation | null>(null);
  const departure = useRef<{ box: DOMRect; opacity: { bar: number; body: number } } | null>(null);
  const [settings, setSettings] = useState(false);
  const [settingsSaveTarget, setSettingsSaveTarget] = useState<HTMLDivElement | null>(null);
  const [help, setHelp] = useState(false);
  const [helpAnchor, setHelpAnchor] = useState<AppFlyoutPoint | null>(null);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [layoutAnchor, setLayoutAnchor] = useState<AppFlyoutPoint | null>(null);
  const layoutFlyout = useWindowFlyout(layoutOpen, panel.current, layoutButton.current, layoutAnchor);
  const openingSplit = useRef(false);
  const keyboardWindow = useRef(false);
  const capturePlacement = (next: AppWindowMode) => {
    placementFrom.current = panel.current?.getBoundingClientRect() ?? null;
    onPlace(next);
  };
  const geometry = useAppWindowGeometry({
    area,
    mode,
    ratio,
    saved,
    categories: request.categories,
    canSnap: !blocked,
    moveTarget: panel,
    save: onSave,
    place: capturePlacement,
    onDetachChange,
  });
  const filling = mode === 'maximized' && !geometry.pulledLoose;
  const hidden = !desktop || status === 'minimized';
  const busy = status === 'minimizing' || status === 'closing';
  const flightReady = status !== 'minimizing' || trayReady;
  const motionInputs = {
    origin,
    trayTarget,
    trayElement,
    onMinimized,
    onRemoved,
    settings,
    mode,
    status,
    automatic: item.automatic,
    originOpacity,
    bounds: geometry.bounds,
  };
  const motion = useRef(motionInputs);
  motion.current = motionInputs;

  useLayoutEffect(() => {
    if (panel.current && !hidden && settings) settingsHeading.current?.focus({ preventScroll: true });
  }, [settings, hidden]);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element || hidden || !flightReady) return;
    if (status === 'visible' && !motion.current.automatic)
      (motion.current.settings ? settingsHeading.current : bar.current)?.focus({ preventScroll: true });
    const end = status === 'minimizing' ? motion.current.trayTarget() : undefined;
    if (prefersReducedMotion()) {
      if (status === 'closing') motion.current.onRemoved();
      if (status === 'closing' || !element.animate || themeMoves()) {
        if (status === 'minimizing') motion.current.onMinimized();
        return;
      }
      const fade = element.animate([{ opacity: status === 'minimizing' ? 1 : 0 }, { opacity: status === 'minimizing' ? 0 : 1 }], {
        duration: 120,
        fill: 'forwards',
      });
      void fade.finished.then(
        () => (status === 'minimizing' && motion.current.status === 'minimizing' ? motion.current.onMinimized() : fade.cancel()),
        () => undefined,
      );
      return () => fade.cancel();
    }
    const from = motion.current.origin;
    const start = motion.current.automatic ? from : departure.current?.box;
    const automaticOpacity = motion.current.automatic ? (motion.current.originOpacity ?? 1) : 1;
    const box = element.getBoundingClientRect();
    const transformTo = (target: DOMRect) =>
      `translate(${target.x - box.x}px, ${target.y - box.y}px) scale(${target.width / box.width}, ${target.height / box.height})`;
    const frames =
      status === 'minimizing' && end
        ? [{ transform: start ? transformTo(start) : 'none' }, { transform: transformTo(end) }]
        : status === 'closing'
          ? [{ transform: start ? transformTo(start) : 'none' }, { transform: 'translateY(12px) scale(.985)' }]
          : [{ transform: from ? transformTo(from) : 'translateY(12px)' }, { transform: 'none' }];
    const duration =
      status === 'closing'
        ? 240
        : status === 'minimizing' || motion.current.automatic
          ? dockMotionDuration
          : motion.current.mode === 'floating'
            ? sectionMotionTiming.surface
            : 300;
    const deadline = performance.now() + duration;
    const options = {
      duration,
      easing: status === 'closing' ? 'cubic-bezier(.4,0,.8,1)' : 'cubic-bezier(.2,.76,.22,1)',
      fill: 'both' as const,
    };
    let animation = element.animate(frames, options);
    // Keep the window itself fully opaque so the title bar can sample the wallpaper during motion.
    const fades: Animation[] = [];
    const parts = [
      { element: bar.current, opacity: departure.current?.opacity.bar ?? automaticOpacity },
      { element: body.current, opacity: departure.current?.opacity.body ?? automaticOpacity },
    ];
    if (status === 'visible') {
      if (body.current) {
        fades.push(body.current.animate([{ opacity: from ? (motion.current.originOpacity ?? 0.35) : 0.75 }, { opacity: 1 }], options));
      }
    } else if (status === 'closing') {
      for (const part of parts) {
        if (part.element) fades.push(part.element.animate([{ opacity: part.opacity }, { opacity: 0 }], options));
      }
    } else if (status === 'minimizing') {
      const timing = { duration, easing: 'linear', fill: 'both' as const };
      for (const part of parts) {
        if (!part.element) continue;
        const windowFade = part.element.animate(appMinimizeCrossfade(part.opacity).window, timing);
        windowFade.id = 'orbis-app-minimize-fade';
        fades.push(windowFade);
      }
      const icon = motion.current.trayElement()?.querySelector<HTMLElement>('.app-logo');
      if (icon) {
        const iconFade = icon.animate(appMinimizeCrossfade().icon, timing);
        iconFade.id = 'orbis-app-tray-reveal';
        fades.push(iconFade);
      }
    }
    const started = document.timeline.currentTime;
    if (started !== null) for (const item of [animation, ...fades]) item.startTime = started;
    const complete = () => {
      if (status === 'minimizing' && motion.current.status === 'minimizing') motion.current.onMinimized();
      else if (status === 'closing' && motion.current.status === 'closing') motion.current.onRemoved();
      else {
        animation.cancel();
        for (const fade of fades) fade.cancel();
      }
    };
    const track = () => {
      flightAnimation.current = animation;
      animation.id = `orbis-app-${status === 'visible' ? 'open' : status}`;
      void animation.finished.then(complete, () => undefined);
    };
    track();
    let resizeFrame = 0;
    const retarget = () => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        if (animation.playState !== 'running') return;
        const start = element.getBoundingClientRect();
        const base = motion.current.bounds;
        const end =
          status === 'minimizing'
            ? motion.current.trayTarget()
            : new DOMRect(base.x, base.y + (status === 'closing' ? 12 : 0), base.width, base.height);
        if (!end) return;
        const transform = (rect: DOMRect) =>
          `translate(${rect.x - base.x}px, ${rect.y - base.y}px) scale(${rect.width / base.width}, ${rect.height / base.height})`;
        animation.cancel();
        animation = element.animate([{ transform: transform(start) }, { transform: transform(end) }], {
          ...options,
          duration: Math.max(80, deadline - performance.now()),
        });
        track();
      });
    };
    window.addEventListener('resize', retarget);
    return () => {
      window.removeEventListener('resize', retarget);
      cancelAnimationFrame(resizeFrame);
      animation.cancel();
      for (const fade of fades) fade.cancel();
    };
  }, [status, hidden, flightReady]);

  const lastPlacement = useRef({ mode, area, bounds: geometry.bounds });
  const placementAnimation = useRef<Animation | null>(null);
  useLayoutEffect(
    () => () => {
      placementAnimation.current?.cancel();
    },
    [],
  );
  useLayoutEffect(() => {
    const before = lastPlacement.current;
    const next = geometry.bounds;
    lastPlacement.current = { mode, area, bounds: next };
    if (before.area !== area || geometry.gestureKind || status !== 'visible') {
      placementAnimation.current?.cancel();
      if (!geometry.gestureKind) placementFrom.current = null;
      return;
    }
    if (hidden || !panel.current || prefersReducedMotion()) {
      placementFrom.current = null;
      return;
    }
    if (before.mode === mode && !placementFrom.current) return;
    const from = placementFrom.current ?? new DOMRect(before.bounds.x, before.bounds.y, before.bounds.width, before.bounds.height);
    placementFrom.current = null;
    flightAnimation.current?.cancel();
    placementAnimation.current?.cancel();
    if (from.x === next.x && from.y === next.y && from.width === next.width && from.height === next.height) return;
    const element = panel.current;
    const animation = element.animate(
      [
        {
          transform: `translate(${from.x - next.x}px, ${from.y - next.y}px) scale(${from.width / next.width}, ${from.height / next.height})`,
        },
        { transform: 'none' },
      ],
      { duration: 300, easing: 'cubic-bezier(.2,.76,.22,1)' },
    );
    placementAnimation.current = animation;
    // The browser keeps the cursor of whatever passes under a resting pointer, so no edge may fly past it.
    element.dataset.placing = '';
    const landed = () => {
      if (placementAnimation.current === animation) delete element.dataset.placing;
    };
    animation.finished.then(landed, landed);
  }, [mode, area, hidden, geometry.bounds, geometry.gestureKind, status]);

  const discard = (action: () => void) => discardThen([request], action);
  const focusBar = () => bar.current?.focus({ preventScroll: true });
  const closeSettings = () => {
    setSettings(false);
    focusBar();
  };
  const closeHelp = useCallback(() => {
    setHelp(false);
    bar.current?.focus({ preventScroll: true });
  }, []);
  const openHelp = () => {
    setSettings(false);
    setLayoutOpen(false);
    setHelp(true);
  };
  const depart = (action: () => void) => {
    const element = panel.current;
    departure.current =
      element && bar.current && body.current
        ? {
            box: element.getBoundingClientRect(),
            opacity: { bar: Number(getComputedStyle(bar.current).opacity), body: Number(getComputedStyle(body.current).opacity) },
          }
        : null;
    action();
  };
  const place = (next: AppWindowMode) => {
    if (next === 'floating') geometry.restoreFloating();
    geometry.cancel();
    capturePlacement(next);
  };
  const flyoutAnchorFrom = (point: AppFlyoutPoint | null, trigger: HTMLElement) =>
    panel.current && appFlyoutAnchor(point, panel.current.getBoundingClientRect(), trigger.getBoundingClientRect());
  const openSplit = (side: 'left' | 'right') => {
    openingSplit.current = true;
    place(side);
  };
  const beginKeyboard = (kind: 'move' | 'resize') => {
    keyboardWindow.current = true;
    geometry.beginKeyboard(kind);
  };
  const preview = geometry.preview === 'maximized' ? area : geometry.preview ? splitAppBounds(geometry.preview, area, ratio) : null;
  return (
    <>
      {preview ? <div className="app-snap-preview" style={rectStyle(preview)} aria-hidden="true" /> : null}
      <dialog
        ref={panel}
        part="window"
        open={!hidden}
        aria-labelledby={titleId}
        aria-describedby={helpId}
        hidden={hidden}
        inert={hidden || busy || undefined}
        className="orbis-app-launcher"
        data-app-window={request.urn}
        data-dock-scroll-ignore
        data-mode={mode}
        data-maximised={filling || undefined}
        data-moving={geometry.gestureKind === 'move' || undefined}
        data-active={active}
        data-gesturing={geometry.gestureKind || undefined}
        data-minimizing={status === 'minimizing'}
        data-closing={status === 'closing'}
        style={{ ...rectStyle(geometry.bounds), zIndex }}
        onPointerDownCapture={raise(onFocus)}
        onFocusCapture={raise(onFocus)}
        onKeyDown={(event) => {
          if (event.defaultPrevented || isComposingInput(event.nativeEvent)) return;
          geometry.keyboard(event);
          if (event.defaultPrevented || event.key !== 'Escape' || !active) return;
          if ((event.target as Element).closest('[role="menu"],[role="listbox"],.react-tooltip')) return;
          event.stopPropagation();
          if (settings) discard(closeSettings);
          else if (help) closeHelp();
          else discard(() => depart(onClose));
        }}
      >
        <span id={helpId} className="visually-hidden">
          Drag the title bar to move or snap. Resize from any edge or corner. In keyboard move or resize mode, use the arrow keys, Enter to save, and
          Escape to cancel. Apps that block embedding need a new tab.
        </span>
        <div
          role="toolbar"
          aria-label="App window controls"
          part="window.title"
          data-active={active}
          className="app-launcher-bar"
          ref={bar}
          tabIndex={-1}
          data-focus-surface="parent"
          {...geometry.move}
          onDoubleClick={(event) => {
            if (!(event.target as HTMLElement).closest('button,a,select')) place(mode === 'maximized' ? 'floating' : 'maximized');
          }}
        >
          <div className="app-launcher-heading">
            <AppLogo part="window.icon" urn={request.urn} url={request.logoUrl} size={28} />
            <div>
              <h2 part="window.label" id={titleId}>
                {request.name}
              </h2>
              <span>{request.serverName || serverName}</span>
            </div>
          </div>
          <div part="window.controls" className="app-launcher-controls">
            <Button
              ref={helpButton}
              part="button window.tool"
              className="app-launcher-close app-window-help-button"
              aria-label="Page not working?"
              aria-expanded={help}
              onClick={(event) => {
                if (help) closeHelp();
                else {
                  setHelpAnchor(flyoutAnchorFrom(event.detail ? { x: event.clientX, y: event.clientY } : null, event.currentTarget));
                  discard(openHelp);
                }
              }}
            >
              <IconHelp size={20} aria-hidden="true" />
              <span>Page not working?</span>
            </Button>
            <Button
              ref={settingsButton}
              part="button window.tool"
              className="app-launcher-close"
              size="icon"
              aria-label="App settings"
              aria-expanded={settings}
              onClick={() => {
                setHelp(false);
                if (settings) discard(() => setSettings(false));
                else setSettings(true);
              }}
            >
              <IconSettings size={18} aria-hidden="true" />
            </Button>
            <DropdownMenu
              modal={false}
              open={layoutOpen}
              onOpenChange={(open) => {
                setLayoutOpen(open);
                if (open) setHelp(false);
              }}
            >
              <DropdownMenuTrigger asChild>
                <Button
                  ref={layoutButton}
                  part="button window.tool"
                  className="app-launcher-close"
                  size="icon"
                  aria-label="Window layout"
                  onPointerDownCapture={(event) => {
                    if (event.button === 0) setLayoutAnchor(flyoutAnchorFrom({ x: event.clientX, y: event.clientY }, event.currentTarget));
                  }}
                  onKeyDownCapture={(event) => {
                    if (['Enter', ' ', 'ArrowDown'].includes(event.key)) setLayoutAnchor(null);
                  }}
                >
                  <IconLayoutColumns size={19} aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                className="app-window-layout-menu"
                ref={layoutFlyout.attach}
                side="bottom"
                align="start"
                alignOffset={layoutFlyout.position?.alignOffset ?? 0}
                sideOffset={layoutFlyout.position?.sideOffset ?? 8}
                avoidCollisions={false}
                style={{
                  maxWidth: layoutFlyout.position?.maxWidth,
                  maxHeight: layoutFlyout.position?.maxHeight,
                  visibility: layoutFlyout.position ? 'visible' : 'hidden',
                }}
                onCloseAutoFocus={(event) => {
                  event.preventDefault();
                  const splitting = openingSplit.current && !keyboardWindow.current;
                  if (splitting) openingSplit.current = false;
                  keyboardWindow.current = false;
                  const picker = splitting ? document.querySelector<HTMLElement>('.app-split-picker:not([inert]) input') : null;
                  if (picker) picker.focus({ preventScroll: true });
                  else focusBar();
                }}
              >
                <DropdownMenuLabel>Window layout</DropdownMenuLabel>
                <DropdownMenuItem disabled={blocked || !canSplitAppWindows(area)} onSelect={() => openSplit('left')}>
                  <IconLayoutSidebar size={18} aria-hidden="true" />
                  Snap left
                </DropdownMenuItem>
                <DropdownMenuItem disabled={blocked || !canSplitAppWindows(area)} onSelect={() => openSplit('right')}>
                  <IconLayoutSidebarRight size={18} aria-hidden="true" />
                  Snap right
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => place('floating')}>
                  <IconWindow size={18} aria-hidden="true" />
                  Floating window
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => beginKeyboard('move')}>
                  <IconArrowsMove size={18} aria-hidden="true" />
                  Move with keyboard
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => beginKeyboard('resize')}>
                  <IconResize size={18} aria-hidden="true" />
                  Resize with keyboard
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              part="button window.tool"
              className="app-launcher-close"
              size="icon"
              aria-label="Open app in new tab"
              onClick={() => discard(onTab)}
            >
              <IconExternalLink size={19} aria-hidden="true" />
            </Button>
            <Button
              part="window.button.maximise"
              data-active={active}
              data-maximised={filling || undefined}
              className="app-launcher-close"
              size="icon"
              aria-label={mode === 'maximized' ? 'Restore app window size' : 'Maximize app window'}
              onClick={() => place(mode === 'maximized' ? 'floating' : 'maximized')}
            >
              {mode === 'maximized' ? <IconArrowsMinimize size={19} aria-hidden="true" /> : <IconArrowsMaximize size={19} aria-hidden="true" />}
            </Button>
            <Button
              part="window.button.minimise"
              data-active={active}
              className="app-launcher-close"
              size="icon"
              aria-label="Minimize app window"
              onClick={() => depart(onMinimize)}
            >
              <IconMinus size={19} aria-hidden="true" />
            </Button>
            <Button
              part="window.button.close"
              data-active={active}
              className="app-launcher-close"
              size="icon"
              aria-label="Close app window"
              onClick={() => discard(() => depart(onClose))}
            >
              <IconX size={19} aria-hidden="true" />
            </Button>
          </div>
        </div>
        <div ref={body} part="window.body" className="app-launcher-body">
          <div className="app-window-document" inert={settings || geometry.gestureKind !== null || undefined} aria-hidden={settings || undefined}>
            {!active && !settings && !boundary && status === 'visible' ? (
              <button
                type="button"
                className="app-window-activate"
                aria-label={`Activate ${request.name} window`}
                onPointerDown={(event) => event.preventDefault()}
                onFocus={focusBar}
                onClick={raise(onFocus)}
              />
            ) : null}
            <AppFrame
              request={request}
              internalIp={internalIp}
              localDomain={localDomain}
              sslPort={sslPort}
              enabled={desktop && status === 'visible'}
              active={active}
              boundary={boundary}
              help={help}
              helpAnchor={helpAnchor}
              flyoutFrame={panel.current}
              helpTrigger={helpButton.current}
              onHelpClose={closeHelp}
              onAddressChange={onAddressChange}
              onTab={onTab}
            />
          </div>
          {settings ? (
            <section part="section" className="app-window-settings" aria-label={`${request.name} settings`}>
              <header>
                <h3 part="section.title" ref={settingsHeading} tabIndex={-1} data-focus-surface="parent">
                  App settings
                </h3>
                <div ref={setSettingsSaveTarget} className="app-window-settings-save-target" />
                <Button ref={settingsClose} size="icon" aria-label="Back to app" onClick={() => discard(closeSettings)}>
                  <IconX size={19} aria-hidden="true" />
                </Button>
              </header>
              <WindowSettings request={request} onSaved={closeSettings} saveTarget={settingsSaveTarget} />
            </section>
          ) : null}
        </div>
        {mode === 'floating'
          ? edges.map((edge) => (
              <button
                key={edge}
                type="button"
                part="window.resize"
                className="app-window-resize"
                data-edge={edge}
                aria-label={`Resize app window from ${edgeNames[edge]}`}
                {...geometry.resize(edge)}
                onKeyDown={(event) => {
                  if (isComposingInput(event.nativeEvent)) return;
                  if (event.key === 'Enter' && !geometry.gestureKind) {
                    event.preventDefault();
                    geometry.beginKeyboard('resize', edge);
                  } else geometry.keyboard(event);
                }}
              />
            ))
          : null}
      </dialog>
    </>
  );
}

const AppFrame = memo(function AppFrame({
  request,
  internalIp,
  localDomain,
  sslPort,
  enabled,
  active,
  boundary,
  help,
  helpAnchor,
  flyoutFrame,
  helpTrigger,
  onHelpClose,
  onAddressChange,
  onTab,
}: {
  request: WindowState['request'];
  internalIp?: string;
  localDomain?: string;
  sslPort?: number;
  enabled: boolean;
  active: boolean;
  boundary?: AppEmbeddingCheck;
  help: boolean;
  helpAnchor: AppFlyoutPoint | null;
  flyoutFrame: HTMLElement | null;
  helpTrigger: HTMLElement | null;
  onHelpClose: () => void;
  onAddressChange?: (url: string) => void;
  onTab: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const loadKey = `${request.launchUrl}:${attempt}`;
  const [observedLoad, setObservedLoad] = useState<string>();
  const [slowLoad, setSlowLoad] = useState<string>();
  const [rememberTab, setRememberTab] = useState(false);
  const [triedAddress, setTriedAddress] = useState<string>();
  const [addressWasChanged, setAddressWasChanged] = useState(false);
  const visible = useWindowVisible();
  const noticeHeading = useRef<HTMLHeadingElement>(null);
  const access = usePlatformAccess();
  // Browser error pages fire load as well. An observed load only clears the waiting indicator.
  const awaitingLoad = observedLoad !== loadKey;
  const check = useAppEmbedding(request, enabled && visible && !boundary);
  const { preferences, update } = useDesktopPreferences();
  const installedApp = !request.urn.includes('/') && !request.urn.startsWith('docker:');
  const mixed = window.location.protocol === 'https:' && request.launchUrl?.startsWith('http:');
  const connectionWarning = request.launchUrl !== triedAddress && shouldOfferAppWindowRecovery(check.data);
  // The server check is advisory. Preserve a loaded browser document and its unsaved state.
  const needsInitialRecovery = awaitingLoad && connectionWarning;
  const stalled = awaitingLoad && slowLoad === loadKey;
  const coversFrame = Boolean(boundary || needsInitialRecovery || stalled);
  const warningMode = coversFrame ? 'page' : help ? 'flyout' : null;
  const installed = useQuery({
    ...getAppOptions({ path: { urn: request.urn } }),
    enabled: !access.restricted && Boolean(onAddressChange && warningMode) && enabled && visible && installedApp,
    staleTime: 30_000,
    retry: false,
  });
  const alternatives =
    onAddressChange && warningMode && installedApp && installed.data?.info.urn === request.urn && !installed.isError
      ? appDestinations(installed.data, { internalIp, localDomain, sslPort }, window.location.hostname, access).filter(
          ({ url }) => appAddress(request.launchUrl) !== url && !appEmbeddingBoundary(url, window.location.origin),
        )
      : [];
  const autoRecover =
    needsInitialRecovery &&
    enabled &&
    visible &&
    !addressWasChanged &&
    !['redirect', 'authentication-required', 'external-address'].includes(check.data?.reason ?? '');
  const alternateChecks = useAppEmbeddingAlternatives(request.urn, alternatives, autoRecover);
  const compatibleAddress = compatibleAppAlternative(alternatives, alternateChecks);
  const findingAddress = autoRecover && (installed.isFetching || alternateChecks.some(({ isPending }) => isPending));
  useLayoutEffect(() => {
    if (!autoRecover || !compatibleAddress || !onAddressChange) return;
    setAddressWasChanged(true);
    onAddressChange(compatibleAddress);
  }, [autoRecover, compatibleAddress, onAddressChange]);
  const waitingForCheck = awaitingLoad && !boundary && !connectionWarning && check.isPending;
  const helpFlyout = useWindowFlyout(warningMode === 'flyout', flyoutFrame, helpTrigger, helpAnchor);
  const notice = (stalled && !boundary && !needsInitialRecovery
    ? {
        title: 'The app is taking longer to open',
        description: 'You can keep waiting, reload the app, or open it in a browser tab.',
      }
    : appEmbeddingWarning(boundary ?? check.data, request.urn)) ?? {
    blocked: false,
    title: 'Connection options',
    description:
      check.data?.reason === 'window-ready' && window.location.hostname === internalIp
        ? 'Your browser may block sign-in cookies here. Use the local HTTPS name for Orbis or open the app in a tab.'
        : check.data?.reason === 'browser-connected'
          ? 'The address answered, but the browser may still block the page or sign-in. Reload the app or open a tab.'
          : check.data?.status === 'not-blocked-by-headers'
            ? 'The initial response permits embedding, but sign-in or later pages may still need a browser tab. Reload the app or open a tab.'
            : 'Some apps block embedded windows or need a browser tab for sign-in. Reload the app or open a tab.',
  };
  useLayoutEffect(() => {
    if (enabled && active && warningMode && !compatibleAddress) noticeHeading.current?.focus({ preventScroll: true });
  }, [enabled, active, warningMode, compatibleAddress]);
  useEffect(() => {
    if (!enabled || !visible || boundary || !awaitingLoad) return;
    const timer = window.setTimeout(() => setSlowLoad(loadKey), 15_000);
    return () => window.clearTimeout(timer);
  }, [enabled, visible, boundary, awaitingLoad, loadKey]);
  const reload = () => setAttempt((value) => value + 1);
  useEffect(() => {
    const again = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === request.urn) setAttempt((value) => value + 1);
    };
    window.addEventListener(reloadAppEvent, again);
    return () => window.removeEventListener(reloadAppEvent, again);
  }, [request.urn]);
  const leaveHelp = () => (help ? onHelpClose() : helpTrigger?.focus({ preventScroll: true }));
  const warning = warningMode ? (
    <section
      ref={coversFrame ? undefined : helpFlyout.attach}
      {...(coversFrame ? { part: 'notice' } : { part: 'popover' })}
      data-level={coversFrame ? 'warning' : undefined}
      className={coversFrame ? 'app-window-compatibility' : 'app-window-recovery-panel'}
      style={
        coversFrame
          ? undefined
          : {
              left: helpFlyout.position?.left,
              top: helpFlyout.position?.top,
              maxWidth: helpFlyout.position?.maxWidth,
              maxHeight: helpFlyout.position?.maxHeight,
              visibility: helpFlyout.position ? 'visible' : 'hidden',
            }
      }
      role={coversFrame ? undefined : 'dialog'}
      aria-label="App window help"
      aria-busy={check.isFetching || findingAddress}
    >
      <div className={coversFrame ? 'app-window-compatibility-content' : 'app-window-recovery-content'}>
        {coversFrame ? <IconAlertTriangle part="notice.icon" size={30} aria-hidden="true" /> : null}
        <h3 {...(coversFrame ? { part: 'notice.title' } : { part: 'popover.title' })} ref={noticeHeading} tabIndex={-1}>
          {notice.title}
        </h3>
        {coversFrame ? null : (
          <Button className="app-window-recovery-close" size="icon" aria-label="Close page help" onClick={onHelpClose}>
            <IconX size={18} aria-hidden="true" />
          </Button>
        )}
        <p {...(coversFrame ? { part: 'notice.text' } : { part: 'popover.body' })}>{notice.description}</p>
        {findingAddress ? <output>Checking other app addresses…</output> : null}
        <label part="form.row" className="app-window-remember-tab">
          <input part="checkbox" type="checkbox" checked={rememberTab} onChange={(event) => setRememberTab(event.target.checked)} />
          <span part="form.label">Always open this app in a new tab</span>
        </label>
        <div className="app-window-compatibility-actions">
          {boundary || check.data?.reason === 'external-address' ? null : (
            <>
              {needsInitialRecovery && (mixed || ('blocked' in notice && notice.blocked)) ? null : needsInitialRecovery ? (
                <Button
                  onClick={() => {
                    setAddressWasChanged(true);
                    setTriedAddress(request.launchUrl);
                    reload();
                    leaveHelp();
                  }}
                >
                  Try in window
                </Button>
              ) : (
                <Button onClick={reload}>Reload app</Button>
              )}
              <Button
                disabled={check.isFetching}
                onClick={async () => {
                  setTriedAddress(undefined);
                  const latest = await check.recheck();
                  if (needsInitialRecovery && latest.data?.status === 'not-blocked-by-headers') reload();
                }}
              >
                Check again
              </Button>
            </>
          )}
          <Button
            intent="primary"
            onClick={() => {
              if (rememberTab)
                update({
                  appLaunch: {
                    ...preferences.appLaunch,
                    apps: { ...preferences.appLaunch.apps, [request.urn]: { ...preferences.appLaunch.apps[request.urn], mode: 'tab' } },
                  },
                });
              onTab();
            }}
          >
            Open tab
          </Button>
        </div>
        {alternatives.length > 0 ? (
          <div className="app-window-alternatives">
            <p>Other app addresses</p>
            <div>
              {alternatives.map(({ label, url }) => (
                <Button
                  key={url}
                  onClick={() => {
                    setAddressWasChanged(true);
                    setTriedAddress(undefined);
                    leaveHelp();
                    onAddressChange?.(url);
                  }}
                >
                  Try {label.toLowerCase()}
                </Button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  ) : null;
  return (
    <>
      {waitingForCheck ? (
        <output className="app-window-loading-note" aria-live="polite">
          Opening app…
        </output>
      ) : null}
      {boundary || needsInitialRecovery || waitingForCheck || (mixed && !check.data?.frameUrl) ? null : (
        <iframe
          key={loadKey}
          className="app-window-frame"
          title={`${request.name} app`}
          src={check.data?.frameUrl ?? request.launchUrl}
          hidden={stalled}
          onLoad={() => {
            if (stalled && noticeHeading.current?.parentElement?.contains(document.activeElement)) {
              helpTrigger?.focus({ preventScroll: true });
            }
            setObservedLoad(loadKey);
          }}
          referrerPolicy="no-referrer"
          allow="fullscreen; clipboard-read; clipboard-write; camera; microphone; geolocation; display-capture"
          sandbox="allow-forms allow-scripts allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox allow-modals allow-presentation"
        />
      )}
      {warning && !coversFrame && flyoutFrame ? createPortal(warning, flyoutFrame) : warning}
    </>
  );
});
