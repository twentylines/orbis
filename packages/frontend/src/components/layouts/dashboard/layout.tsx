import { SystemToolbar } from '@/desktop/system-toolbar';
import { workspaceEditingEvent } from '@/desktop/workspace-layout';
import { RecoveryScene } from '@/components/recovery-progress/recovery-scene';
import { useStartupComplete, useStartupSession } from '@/components/startup/startup-boundary';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { rememberLogout } from '@/desktop/session-motion';
import toast from 'react-hot-toast';
import { logout, userContext } from '@/api-client';
import { useUserContext } from '@/context/user-context';
import { useAppContext } from '@/context/app-context';
import { Assistant } from '@/modules/assistant/assistant';
import { FrameworkCoreSlots } from '@/modules/theme-packs/framework-core-slots';
import { currentSessionMorphExit } from '@/components/startup/session-morph';
import { useFrameworkStartup } from '@/modules/theme-packs/framework-startup';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { PageTitle } from '@/components/page-title/page-title';
import { useDesktopPreferences } from '@/desktop/preferences';
import { DesktopWallpaper } from '@/desktop/wallpaper';
import { DesktopTaskLink } from '@/desktop/desktop-task-link';
import { CommandSearch } from '@/desktop/command-search';
import { requestCatalogueReturn } from '@/desktop/catalogue-return';
import { desktopNavigation as navigation, dockNavigation } from '@/desktop/navigation';
import { useSectionMotion } from '@/desktop/section-motion';
import { useEscapeBack } from '@/desktop/use-escape-back';
import { isRestoredFocus, useTabFocus } from '@/desktop/use-tab-focus';
import { RouteSurface } from '@/desktop/route-surface';
import { DelayedRouteLoading } from '@/desktop/route-loading';
import { clearNavigation, rememberNavigation } from '@/components/startup/navigation-recovery';
import { endDesktopSessionEvent, forgetAuthenticatedSession } from '@/components/startup/auth-session-navigation';
import { AppLauncherProvider, MinimizedApps } from '@/desktop/app-launcher';
import { CoreInstallProvider } from '@/modules/updates/pages/core-install-notice';
import { HostUpdateProvider, useHostUpdateWatch } from '@/desktop/host-update-watch';
import { coreWatchIsActive } from '@/desktop/core-update-state';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { ErrorBoundary } from 'react-error-boundary';
import { Button } from '@/components/ui/Button';
import { DockBack, DockContent, DockGlass, DockMain, DockScrollReveal, useDockMotion } from '@/desktop/dock';
import { useDockStartupReveal } from '@/desktop/dock-startup';
import { dockMode, dockStyle } from '@/desktop/dock-scroll-state';
import { useDockCorner } from '@/desktop/use-dock-corner';
import { useDockScroll } from '@/desktop/use-dock-scroll';
import { useNavigationPreload, useNavigationWarmup } from '@/desktop/navigation-warmup';
import { OrbisUpdateIcon, OrbisUpdateNotice } from '@/desktop/orbis-update-notice';
import { useDockBackEntry, useDockBackHost } from '@/desktop/dock-back';
import { useDockSectionMenu } from '@/desktop/dock-sections';
import { usePageScrollRestoration } from '@/desktop/page-scroll';
import { revealPageFocus, watchTabViewport, watchViewportInsets } from '@/desktop/window-viewport';
import { ClusterConnection, ClusterProvider, ClusterServerLabel, ClusterSwitcher } from '@/desktop/cluster';
import { HostBatteryIndicator } from '@/desktop/host-battery';
import { TailscaleAccessControl } from '@/desktop/tailscale-control';
import { IconApps, IconLogout, IconMoon, IconSun } from '@tabler/icons-react';
import { QueryErrorResetBoundary } from '@tanstack/react-query';
import { Activity, lazy, Suspense, useLayoutEffect, useRef, useState, type PropsWithChildren, type ReactNode } from 'react';
import { Link, useLocation, useMatches, useNavigation, useNavigate } from 'react-router';
import '@/desktop/category-styles.css';
import './layout.css';
import '@/desktop/density.css';
import '@/desktop/phone.css';

const FrameworkWorkspace = lazy(() => import('@/modules/theme-packs/framework-workspace'));
const Welcome = lazy(() => import('@/components/welcome/welcome').then((module) => ({ default: module.Welcome })));

export const DashboardLayoutSuspense = () => {
  const { setWorkspaceLoading } = useDesktopPreferences();
  useLayoutEffect(() => {
    setWorkspaceLoading(true);
    return () => setWorkspaceLoading(false);
  }, [setWorkspaceLoading]);
  return null;
};

export const DashboardLayout = ({ children }: PropsWithChildren) => {
  const { isLoggedIn, isGuestDashboardEnabled, endSession, sessionEpoch } = useUserContext();
  const { user } = useAppContext();
  const startupSession = useStartupSession();
  const navigate = useNavigate();
  const { preferences, resolvedMode, update, requiresOnboarding, workspaceCapabilities } = useDesktopPreferences();
  const location = useLocation();
  const matches = useMatches();
  const routeNavigation = useNavigation();
  const pendingDestination = routeNavigation.location;
  useLayoutEffect(() => {
    try {
      if (pendingDestination && (!routeNavigation.formMethod || routeNavigation.formMethod.toLowerCase() === 'get')) {
        rememberNavigation(
          window.sessionStorage,
          location.pathname + location.search + location.hash,
          pendingDestination.pathname + pendingDestination.search + pendingDestination.hash,
          Date.now(),
        );
      } else if (routeNavigation.state === 'idle') clearNavigation(window.sessionStorage);
    } catch {
      // The workspace remains usable when this browser disables session storage.
    }
  }, [pendingDestination, routeNavigation.state, routeNavigation.formMethod, location.pathname, location.search, location.hash]);
  const [loggingOff, setLoggingOff] = useState(false);
  const [setupPrompt, setSetupPrompt] = useState<{ epoch: object; content: ReactNode } | null>(null);
  const leaving = useRef(false);
  const desktop = useRef<HTMLDivElement>(null);
  useEscapeBack(!requiresOnboarding && !loggingOff);
  useTabFocus();
  const dock = useRef<HTMLElement>(null);
  const corner = dockStyle(preferences.appearance) === 'corner';
  const mode = corner ? 'corner' : dockMode(preferences.appearance);
  const dockScroll = useDockScroll(dock, location.pathname + location.search, !requiresOnboarding && !loggingOff, mode);
  useDockCorner(dock, corner && !dockScroll.collapsed, dockScroll.collapse);
  useLayoutEffect(() => {
    const receive = (event: Event) => {
      const editing = Boolean((event as CustomEvent<boolean>).detail);
      desktop.current?.toggleAttribute('data-workspace-editing', editing);
      if (dock.current) dock.current.inert = editing;
    };
    window.addEventListener(workspaceEditingEvent, receive);
    return () => window.removeEventListener(workspaceEditingEvent, receive);
  }, []);
  useDockStartupReveal(desktop, !requiresOnboarding);
  const startupComplete = useStartupComplete();
  const themeWorkspace = isLoggedIn && user.operator === true && workspaceCapabilities?.frameworkThemes === true && !requiresOnboarding;
  const prepareTheme = themeWorkspace && workspaceCapabilities?.frameworkSelected === true && !startupComplete && !loggingOff;
  const themeStartup = useFrameworkStartup(sessionEpoch, prepareTheme);
  const preloadNavigation = useNavigationPreload(startupComplete && !requiresOnboarding && !loggingOff);
  const warmNavigation = useNavigationWarmup(preloadNavigation);
  useLayoutEffect(() => {
    if (requiresOnboarding) return;
    const element = dock.current;
    if (!element) return;
    const shell = desktop.current;
    const stopWatching = shell && watchTabViewport(shell);
    const root = document.documentElement;
    const property = '--orbis-dock-height';
    const previous = root.style.getPropertyValue(property);
    const bar = document.querySelector<HTMLElement>('.desktop-system-bar');
    const barProperty = '--orbis-bar-bottom';
    const previousBar = root.style.getPropertyValue(barProperty);
    let dockHeight = 0;
    let barBottom = 0;
    let viewportWidth = innerWidth;
    let viewportHeight = innerHeight;
    const measure = (height = element.offsetHeight) => {
      const nextHeight = Math.round(height);
      const nextBottom = bar?.offsetHeight ? Math.ceil(Number.parseFloat(getComputedStyle(bar).top) + bar.offsetHeight) : 0;
      const heightChanged = nextHeight > 0 && nextHeight !== dockHeight;
      const bottomChanged = nextBottom > 0 && nextBottom !== barBottom;
      const viewportChanged = viewportWidth !== innerWidth || viewportHeight !== innerHeight;
      if (!heightChanged && !bottomChanged && !viewportChanged) return;
      viewportWidth = innerWidth;
      viewportHeight = innerHeight;
      if (heightChanged) {
        dockHeight = nextHeight;
        root.style.setProperty(property, `${dockHeight}px`);
      }
      if (bottomChanged) {
        barBottom = nextBottom;
        root.style.setProperty(barProperty, `${barBottom}px`);
      }
      const active = document.activeElement;
      if (
        !shell?.style.getPropertyValue('--orbis-tab-height') &&
        active instanceof HTMLElement &&
        active.matches('#desktop-content :focus-visible')
      ) {
        const bounds = active.getBoundingClientRect();
        if (bounds.bottom > 0 && bounds.top < innerHeight) revealPageFocus(active);
      }
    };
    const stopFollowing = watchViewportInsets(root, () => measure());
    measure();
    let resizeFrame = 0;
    let observedDockHeight: number | undefined;
    const scheduleMeasure = () => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        const height = observedDockHeight;
        observedDockHeight = undefined;
        measure(height);
      });
    };
    const observer = new ResizeObserver((entries) => {
      const dockEntry = entries.find((entry) => entry.target === element);
      if (dockEntry) observedDockHeight = dockEntry.borderBoxSize?.[0]?.blockSize;
      scheduleMeasure();
    });
    observer.observe(element, { box: 'border-box' });
    if (bar) observer.observe(bar);
    window.addEventListener('resize', scheduleMeasure);
    return () => {
      stopWatching?.();
      stopFollowing();
      observer.disconnect();
      cancelAnimationFrame(resizeFrame);
      window.removeEventListener('resize', scheduleMeasure);
      if (previous) root.style.setProperty(property, previous);
      else root.style.removeProperty(property);
      if (previousBar) root.style.setProperty(barProperty, previousBar);
      else root.style.removeProperty(barProperty);
    };
  }, [requiresOnboarding]);
  const hasPageHeading = matches.some((match) =>
    [
      'app-details',
      'app-details-store',
      'custom-app',
      'custom-app-create',
      'cluster-app-preview',
      'app-update',
      'app-store-app-update',
      'app-edit',
      'app-edit-custom',
    ].includes(match.id),
  );
  usePageScrollRestoration(!requiresOnboarding);
  useSectionMotion(!requiresOnboarding);
  const handleLogout = async () => {
    if (leaving.current) return;
    leaving.current = true;
    publishThemeSound('session.logout');
    toast.dismiss();
    setLoggingOff(true);
    rememberLogout(true);
    startupSession.begin('logging-out');
    const exit = currentSessionMorphExit();
    try {
      const request = logout({ throwOnError: true }).then(() => {
        try {
          forgetAuthenticatedSession(window.sessionStorage);
          clearNavigation(window.sessionStorage);
        } catch {
          /* Storage is optional. */
        }
        window.dispatchEvent(new Event(endDesktopSessionEvent));
      });
      await Promise.all([request, exit.finished]);
      const response = await userContext({ credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(4000), throwOnError: true }).catch(
        () => undefined,
      );
      const publicContext = response?.data?.isLoggedIn === false ? response.data : undefined;
      const guestDashboard = publicContext?.isGuestDashboardEnabled ?? isGuestDashboardEnabled;
      await endSession(publicContext);
      await navigate(guestDashboard ? '/dashboard' : '/login', { replace: true });
      void startupSession.finish();
    } catch {
      exit.cancel();
      rememberLogout(false);
      leaving.current = false;
      setLoggingOff(false);
      await startupSession.finish();
      toast.error('Unable to log out. Try again.');
    }
  };

  const current = navigation.find((item) => location.pathname === item.path || location.pathname.startsWith(`${item.path}/`));
  const pendingPath = routeNavigation.location?.pathname;
  const pendingSection =
    pendingPath && pendingPath !== location.pathname
      ? navigation.find((item) => pendingPath === item.path || pendingPath.startsWith(`${item.path}/`))
      : undefined;
  const dockSection = pendingSection ?? current;
  useDockBackHost(dock, !requiresOnboarding);
  const dockBack = useDockBackEntry() !== null;
  const sectionMenu = useDockSectionMenu(dock, corner ? undefined : dockSection?.path, dockScroll.collapsed);
  useDockMotion(
    dock,
    !requiresOnboarding,
    corner,
    {
      selected: dockNavigation.findIndex((item) => item.path === dockSection?.path),
      collapsed: dockScroll.collapsed,
      scrollTop: dockScroll.canScrollToTop,
      iconOnly: mode === 'auto',
      back: dockBack,
      sections: sectionMenu.sections?.items.length ?? 0,
      open: sectionMenu.open,
    },
    {
      onHot: (index) => {
        const target = dockNavigation[index];
        if (target) warmNavigation(target.path);
      },
      expand: dockScroll.expand,
      onSections: sectionMenu.setOpen,
    },
  );

  if (requiresOnboarding)
    return (
      <Suspense fallback={<DashboardLayoutSuspense />}>
        <Welcome showSetupPrompt={(content) => setSetupPrompt(content ? { epoch: sessionEpoch, content } : null)} />
      </Suspense>
    );

  const CornerIcon = dockNavigation.find((item) => item.path === dockSection?.path)?.Icon ?? IconApps;
  const isHome = current?.path === '/dashboard';
  const isTool = current && current.path !== '/dashboard';
  const sectionLabel = current?.label ?? 'Application';
  // A cold section must never retain the previous Suspense content under its new title.
  const routeContent = (
    <DesktopRouteContent key={current?.path} label={sectionLabel}>
      {children}
    </DesktopRouteContent>
  );
  return (
    <HostUpdateProvider suspended={loggingOff} desktopReady={startupComplete}>
      <CoreInstallProvider session={sessionEpoch} suspended={loggingOff}>
        <ClusterProvider>
          {setupPrompt?.epoch === sessionEpoch && !loggingOff && user.operator ? setupPrompt.content : null}
          <AppLauncherProvider>
            <div
              ref={desktop}
              className="desktop orbis-theme"
              data-page-scroll={isTool ? undefined : ''}
              data-session-state={loggingOff ? 'logging-out' : undefined}
              data-desktop-preset={preferences.preset}
              data-desktop-mode={resolvedMode}
              data-desktop-density={preferences.density}
              data-desktop-wallpaper={preferences.wallpaper}
            >
              <DesktopWallpaper />
              <FrameworkCoreSlots
                systemBar={
                  <header className="desktop-system-bar">
                    <span className="desktop-system-material" aria-hidden="true" />
                    <Link
                      to="/dashboard"
                      state={{ workspaceEntrance: true }}
                      className="desktop-brand"
                      aria-label="Orbis workspace"
                      onClick={(event) => {
                        if (location.pathname === '/dashboard' && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)
                          event.preventDefault();
                      }}
                    >
                      <OrbisLogo size={28} />
                      <span className="desktop-product">Orbis</span>
                      <span className="desktop-server-name">
                        <ClusterServerLabel />
                      </span>
                    </Link>
                    <span className="desktop-current" aria-current="page">
                      <span className="desktop-current-label">{sectionLabel}</span>
                    </span>
                    <SystemToolbar
                      actions={{
                        mode: (
                          <button
                            type="button"
                            className="desktop-mode-toggle"
                            aria-label={`Switch to ${resolvedMode === 'dark' ? 'light' : 'dark'} mode`}
                            aria-pressed={resolvedMode === 'dark'}
                            onClick={() => update({ mode: resolvedMode === 'dark' ? 'light' : 'dark' })}
                          >
                            {resolvedMode === 'dark' ? <IconSun size={20} aria-hidden="true" /> : <IconMoon size={20} aria-hidden="true" />}
                          </button>
                        ),
                        tasks: <DesktopTaskLink />,
                        battery: <HostBatteryIndicator />,
                        search: <CommandSearch />,
                        connection: (
                          <>
                            <ClusterConnection />
                            <ClusterSwitcher />
                            <TailscaleAccessControl />
                          </>
                        ),
                        logout: <DesktopLogoutButton disabled={!isLoggedIn || loggingOff} onClick={() => void handleLogout()} />,
                      }}
                    >
                      <OrbisUpdateNotice />
                    </SystemToolbar>
                  </header>
                }
                workspace={
                  <main
                    className="desktop-main"
                    id="desktop-content"
                    aria-busy={Boolean(pendingPath && pendingPath !== location.pathname)}
                    onFocusCapture={(event) => {
                      if (!isRestoredFocus(event.nativeEvent) && event.target.matches(':focus-visible')) revealPageFocus(event.target);
                    }}
                  >
                    {isTool ? (
                      <RouteSurface section={location.pathname} label={current.label} icon={<current.Icon size={19} stroke={1.8} />}>
                        {!hasPageHeading && location.pathname.split('/').filter(Boolean).length > 1 ? (
                          <div className="desktop-route-title">
                            <PageTitle />
                          </div>
                        ) : null}
                        {routeContent}
                      </RouteSurface>
                    ) : isHome ? null : (
                      <div className="desktop-view desktop-view-home">{routeContent}</div>
                    )}
                    <RetainedHome active={isHome} sessionEpoch={sessionEpoch}>
                      {isHome ? children : null}
                    </RetainedHome>
                  </main>
                }
                navigation={
                  <nav
                    ref={dock}
                    className="desktop-dock"
                    aria-label="Main navigation"
                    data-dock-mode={mode}
                    data-scroll-collapsed={dockScroll.collapsed || undefined}
                    data-scroll-top={dockScroll.canScrollToTop || undefined}
                    data-back={dockBack || undefined}
                  >
                    <DockGlass />
                    <DockMain
                      inert={dockScroll.collapsed}
                      links={dockNavigation.map(({ path, label, dockLabel, Icon }) => (
                        <Link
                          key={path}
                          to={path}
                          draggable={false}
                          onClick={(event) => {
                            if (
                              event.defaultPrevented ||
                              event.button !== 0 ||
                              event.metaKey ||
                              event.ctrlKey ||
                              event.shiftKey ||
                              event.altKey ||
                              current?.path !== path
                            )
                              return;
                            if (sectionMenu.sections?.path === path && location.pathname === path) {
                              event.preventDefault();
                              sectionMenu.setOpen(!sectionMenu.open, event.detail === 0);
                            } else if ((path === '/dashboard' && location.pathname === path) || requestCatalogueReturn(path)) event.preventDefault();
                          }}
                          prefetch={preloadNavigation && (path === '/apps' || path === '/app-store') ? 'render' : 'intent'}
                          onPointerEnter={() => warmNavigation(path)}
                          onTouchStart={() => warmNavigation(path)}
                          onFocus={(event) => {
                            if (!isRestoredFocus(event.nativeEvent)) warmNavigation(path);
                          }}
                          className={`desktop-dock-item ${dockSection?.path === path ? 'is-active' : ''}`}
                          aria-label={label}
                          aria-current={current?.path === path ? 'page' : undefined}
                          aria-expanded={sectionMenu.sections?.path === path && location.pathname === path ? sectionMenu.open : undefined}
                          aria-busy={pendingSection?.path === path || undefined}
                        >
                          <DockContent
                            icon={path === '/updates' ? <OrbisUpdateIcon /> : <Icon size={20} stroke={1.8} aria-hidden="true" />}
                            label={dockLabel ?? label}
                          />
                        </Link>
                      ))}
                      sections={sectionMenu.sections}
                      open={sectionMenu.open}
                      onChoose={() => sectionMenu.setOpen(false)}
                    />
                    <DockScrollReveal
                      {...dockScroll}
                      corner={
                        corner ? (
                          dockSection?.path === '/updates' ? (
                            <OrbisUpdateIcon />
                          ) : (
                            <CornerIcon size={22} stroke={1.8} aria-hidden="true" />
                          )
                        ) : undefined
                      }
                    />
                    <MinimizedApps />
                    <DockBack />
                  </nav>
                }
                theme={
                  themeWorkspace &&
                  (prepareTheme || ((startupComplete || loggingOff) && (workspaceCapabilities?.frameworkSelected || themeStartup.selected))) &&
                  !themeStartup.timedOut ? (
                    <ErrorBoundary fallback={null} onError={themeStartup.ready}>
                      <Suspense fallback={null}>
                        <FrameworkWorkspace accountId={user.id} onLogout={handleLogout} onReady={prepareTheme ? themeStartup.ready : undefined} />
                      </Suspense>
                    </ErrorBoundary>
                  ) : themeWorkspace && themeStartup.timedOut ? (
                    <Button type="button" className="desktop-layout-retry" onClick={themeStartup.retry}>
                      Retry theme
                    </Button>
                  ) : null
                }
              />
              {loggingOff ? null : <Assistant />}
              {loggingOff ? null : <RestartUpdateCover />}
            </div>
          </AppLauncherProvider>
        </ClusterProvider>
      </CoreInstallProvider>
    </HostUpdateProvider>
  );
};

function DesktopLogoutButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" className="desktop-icon-button" aria-label="Log out" disabled={disabled} onClick={onClick}>
      <IconLogout size={20} aria-hidden="true" />
    </button>
  );
}

function RestartUpdateCover() {
  const { packageJob, unavailable, restart } = useHostUpdateWatch();
  const [restartId, setRestartId] = useState<string | null>(null);
  const restartActive = restart?.job?.state === 'restarting';
  const pendingRestartId = restartActive ? restart?.job?.id : null;
  const restartAvailable = restart?.available;
  useLayoutEffect(() => {
    if (pendingRestartId) {
      setRestartId(pendingRestartId);
      return;
    }
    if (!restartId || !restartAvailable) return;
    const timer = window.setTimeout(() => setRestartId(null), prefersReducedMotion() ? 0 : 420);
    return () => window.clearTimeout(timer);
  }, [pendingRestartId, restartAvailable, restartId]);
  if (restartActive || restartId) {
    const finished = !restartActive && restart?.available;
    return (
      <RecoveryScene
        variant="restart"
        indicator="restart"
        active={!finished}
        departing={finished}
        title={finished ? (restart?.job?.state === 'failed' ? 'Restart paused' : 'Server reconnected') : 'Restarting your server'}
        detail={
          finished
            ? restart?.job?.state === 'failed'
              ? 'Try restarting again from Updates.'
              : 'Orbis is ready.'
            : 'Orbis will reconnect automatically.'
        }
      />
    );
  }
  if (unavailable && packageJob && ['queued', 'running'].includes(packageJob.state)) {
    return <RecoveryScene variant="restart" indicator="restart" active title="Restarting services" detail="Orbis will reconnect automatically." />;
  }
  return null;
}

function RetainedHome({ active, children, sessionEpoch }: PropsWithChildren<{ active: boolean; sessionEpoch: object }>) {
  const [home, setHome] = useState<{ epoch: object; content: ReactNode } | null>(null);

  useLayoutEffect(() => {
    setHome((previous) => {
      if (active && children) {
        if (previous?.epoch === sessionEpoch && previous.content === children) return previous;
        return { epoch: sessionEpoch, content: children };
      }
      return previous?.epoch === sessionEpoch ? previous : null;
    });
  }, [active, children, sessionEpoch]);

  if (home && home.epoch !== sessionEpoch) return null;
  if (!active && !home) return null;

  // Keep loaded image elements in Home while React detaches its effects.
  // Only the active Home surface should take part in startup and route motion.
  return (
    <div className={active ? 'desktop-view desktop-view-home' : 'desktop-view'} hidden={!active}>
      <Activity mode={active ? 'visible' : 'hidden'}>
        <DesktopRouteContent label="Workspace">{active ? children : home?.content}</DesktopRouteContent>
      </Activity>
    </div>
  );
}

function DesktopRouteContent({ children, label }: PropsWithChildren<{ label: string }>) {
  const location = useLocation();
  const { watch } = useHostUpdateWatch();
  return (
    <QueryErrorResetBoundary>
      {({ reset }) => (
        <ErrorBoundary
          onReset={reset}
          resetKeys={[location.pathname + location.search]}
          fallbackRender={({ resetErrorBoundary }) => (
            <output className="desktop-section-unavailable">
              <span>
                {coreWatchIsActive(watch)
                  ? 'The server is restarting. This section will be available when the update finishes.'
                  : 'This section could not be loaded.'}
              </span>
              <Button onClick={resetErrorBoundary}>Retry</Button>
            </output>
          )}
        >
          <div className="desktop-route-content">
            <div className="desktop-route-children">
              <Suspense
                fallback={
                  <div className="desktop-route-placeholder">
                    <DelayedRouteLoading label={`Loading ${label.toLowerCase()}…`} />
                  </div>
                }
              >
                {children}
              </Suspense>
            </div>
          </div>
        </ErrorBoundary>
      )}
    </QueryErrorResetBoundary>
  );
}
