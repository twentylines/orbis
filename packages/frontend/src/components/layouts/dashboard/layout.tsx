import { useStartupComplete } from '@/components/startup/startup-boundary';
import { useUserContext } from '@/context/user-context';
import { useAppContext } from '@/context/app-context';
import { useLook } from '@/modules/themes/active-look';
import { rememberCoverPerson } from '@/modules/themes/session/session-cover';
import { PageTitle } from '@/components/page-title/page-title';
import { useDesktopPreferences } from '@/desktop/preferences';
import { DesktopWallpaper } from '@/desktop/wallpaper';
import { desktopNavigation as navigation } from '@/desktop/navigation';
import { useSectionMotion } from '@/desktop/section-motion';
import { useEscapeBack } from '@/desktop/use-escape-back';
import { isRestoredFocus, useTabFocus } from '@/desktop/use-tab-focus';
import { AskBar } from '@/desktop/ask-bar';
import { OrbisDock } from '@/desktop/orbis-dock';
import { SystemBar } from '@/desktop/system-bar';
import { useBarRoom } from '@/desktop/use-bar-room';
import { useOpenPageMark } from '@/modules/themes/workspace/current-page';
import { RouteSurface } from '@/desktop/route-surface';
import { clearNavigation, rememberNavigation } from '@/components/startup/navigation-recovery';
import { AppLauncherProvider, MinimizedApps } from '@/desktop/app-launcher';
import { CoreInstallProvider } from '@/modules/updates/pages/core-install-notice';
import { HostUpdateProvider } from '@/desktop/host-update-watch';
import { ErrorBoundary } from 'react-error-boundary';
import { useDockStartupReveal } from '@/desktop/dock-startup';
import { usePageScrollRestoration } from '@/desktop/page-scroll';
import { revealPageFocus } from '@/desktop/window-viewport';
import { ClusterProvider } from '@/desktop/cluster';
import { DesktopRouteContent, hasOwnHeading } from './route-content';
import { RestartUpdateCover, useLogout } from './session';
import { Activity, lazy, Suspense, useCallback, useLayoutEffect, useRef, useState, type PropsWithChildren, type ReactNode } from 'react';
import { useLocation, useMatches, useNavigation } from 'react-router';
import '@/desktop/category-styles.css';
import './layout.css';
import '@/desktop/density.css';
import '@/desktop/phone.css';
import { useBodyMark } from '@/lib/body-mark';

const ThemedDashboard = lazy(() => import('@/modules/themes/workspace/themed-dashboard'));
const SetupBridge = lazy(() => import('@/components/setup/setup-bridge').then((module) => ({ default: module.SetupBridge })));
const LiveThemeSound = lazy(() => import('@/modules/interface-theme/live-theme-sound'));

const themeBroke = (error: unknown) => {
  void import('@/modules/themes/loader/theme-loader').then(({ failTheme }) => failTheme(error));
};

export const DashboardLayoutSuspense = () => {
  const { setWorkspaceLoading } = useDesktopPreferences();
  useLayoutEffect(() => {
    setWorkspaceLoading(true);
    return () => setWorkspaceLoading(false);
  }, [setWorkspaceLoading]);
  return null;
};

export const DashboardLayout = ({ children }: PropsWithChildren) => {
  const { isLoggedIn } = useUserContext();
  const { user } = useAppContext();
  const { requiresOnboarding } = useDesktopPreferences();
  useLayoutEffect(() => {
    if (isLoggedIn) rememberCoverPerson({ user: user.username });
  }, [isLoggedIn, user.username]);
  const look = useLook();
  const usual = <DefaultDashboard>{children}</DefaultDashboard>;
  return (
    <>
      {!look?.windows || !isLoggedIn || requiresOnboarding ? (
        usual
      ) : (
        <ErrorBoundary fallback={usual} onError={themeBroke}>
          <Suspense fallback={<DashboardLayoutSuspense />}>
            <ThemedDashboard look={look} />
          </Suspense>
        </ErrorBoundary>
      )}
      {isLoggedIn && look?.theme ? (
        <ErrorBoundary fallback={null}>
          <Suspense fallback={null}>
            <LiveThemeSound sounds={look.theme.sounds} accountId={user.id} />
          </Suspense>
        </ErrorBoundary>
      ) : null}
    </>
  );
};

const DefaultDashboard = ({ children }: PropsWithChildren) => {
  const { sessionEpoch } = useUserContext();
  const { user } = useAppContext();
  const { preferences, resolvedMode, requiresOnboarding } = useDesktopPreferences();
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
  const { loggingOff, handleLogout } = useLogout();
  const [setupPrompt, setSetupPrompt] = useState<{ epoch: object; content: ReactNode } | null>(null);
  const showSetupPrompt = useCallback((content: ReactNode) => setSetupPrompt(content ? { epoch: sessionEpoch, content } : null), [sessionEpoch]);
  const desktop = useRef<HTMLDivElement>(null);
  useBodyMark('orbis-theme');
  useEscapeBack(!requiresOnboarding && !loggingOff);
  useTabFocus();
  useDockStartupReveal(desktop, !requiresOnboarding);
  const startupComplete = useStartupComplete();
  const theme = useLook()?.theme;
  const { topbar: top, dock: menu } = theme ?? {};
  useBarRoom(desktop, !requiresOnboarding, `${top ? theme?.identity : ''} ${menu ? theme?.identity : ''}`);
  useOpenPageMark(theme !== undefined && !requiresOnboarding);
  const leave = useRef(handleLogout);
  leave.current = handleLogout;
  const logOut = useCallback(() => void leave.current(), []);
  const hasPageHeading = hasOwnHeading(matches);
  usePageScrollRestoration(!requiresOnboarding);
  useSectionMotion(!requiresOnboarding);
  const current = navigation.find((item) => location.pathname === item.path || location.pathname.startsWith(`${item.path}/`));
  const pendingPath = routeNavigation.location?.pathname;
  if (requiresOnboarding)
    return (
      <Suspense fallback={<DashboardLayoutSuspense />}>
        <SetupBridge showSetupPrompt={showSetupPrompt} />
      </Suspense>
    );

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
              part="desktop"
              className="desktop orbis-theme"
              data-page-scroll={isTool ? undefined : ''}
              data-session-state={loggingOff ? 'logging-out' : undefined}
              data-desktop-preset={preferences.preset}
              data-desktop-mode={resolvedMode}
              data-desktop-density={preferences.density}
              data-desktop-wallpaper={preferences.wallpaper}
            >
              <DesktopWallpaper />
              {top ? (
                <top.View
                  key={theme?.identity}
                  ending={loggingOff}
                  logOut={logOut}
                  duties={{ apps: menu !== undefined && !menu.has.tray, leave: !top.has.leave && !menu?.has.leave }}
                />
              ) : (
                <SystemBar page={sectionLabel} leaving={loggingOff} onLogout={logOut} />
              )}
              {top && !top.has.search ? (
                <div className="theme-search-place">
                  <AskBar />
                </div>
              ) : null}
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
              {menu ? (
                <menu.View key={theme?.identity} ending={loggingOff} logOut={logOut} duties={{ apps: true, leave: false }} />
              ) : (
                <OrbisDock ending={loggingOff} />
              )}
              {menu && !menu.has.tray && !top?.has.tray ? <MinimizedApps /> : null}
              {loggingOff ? null : <RestartUpdateCover />}
            </div>
          </AppLauncherProvider>
        </ClusterProvider>
      </CoreInstallProvider>
    </HostUpdateProvider>
  );
};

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
