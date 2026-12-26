import { discardThen } from './open-pages';
import { endDesktopSessionEvent } from '@/components/startup/auth-session-navigation';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type PropsWithChildren,
  type ReactNode,
} from 'react';
import { useLocation } from 'react-router';
import { IconX } from '@tabler/icons-react';
import toast from 'react-hot-toast';
import { AppLogo } from '@/components/app-logo/app-logo';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import type { DesktopWindowBounds } from '@runtipi/common/schemas';
import { useDesktopWindows } from './window-viewport';
import { raiseWindow } from './window-stack';
import { dockNavigationFocusTarget } from './dock';
import { dockTraySlot } from './dock-tray';
import { useDesktopPreferences } from './preferences';
import { useReviewedAppLaunch } from './paired-address-confirmation';
import { appRestorePlan } from './app-opening';
import { readOpenedApps, rememberOpenedApp, type OpenedApps } from './app-library';
import { appWindowReducer, appWorkspace, minimizedAppGroups, type AppLaunchRequest } from './app-window-state';
import { useAppWindowArea } from './app-window-area';
import { desktopNavigation } from './navigation';
import { AppEmbeddingProvider } from './app-embedding';
import { appLaunchEvent, reloadAppEvent } from './app-launch-event';
import { usePlatformAccess } from './platform-access-context';
import { allowsAppAddress, privateAppAccessMessage } from './platform-access';
import { pairedPrivateAccessMessage, usePairedPlatformAccess } from './cluster-platform-access';

import { createLazy } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';

const appWindowLayer = createLazy(
  () => import('./app-window-layer'),
  (module) => module.AppWindowLayer,
);
const AppWindowLayer = appWindowLayer.Component;
const trayMemberSelector = (urn: string) => `[data-tray-member="${CSS.escape(urn)}"]`;

const AppLauncherContext = createContext<(request: AppLaunchRequest, tab?: boolean) => boolean>(() => false);
const AppTrayContext = createContext<ReactNode>(null);
const OpenedAppsContext = createContext<OpenedApps>({});
export const useOpenedApps = () => useContext(OpenedAppsContext);
export const useAppLauncher = () => useContext(AppLauncherContext);
export const MinimizedApps = () => useContext(AppTrayContext);
export type OpenApp = { urn: string; name: string; logoUrl?: string | undefined; visible: boolean; show: () => void; minimise: () => void } & {
  maximised: boolean;
  maximise: (maximised: boolean) => void;
  reload: () => void;
  close: () => void;
};
/** For a theme that lists windows itself. `place` holds the buttons that minimised windows go to, marked with data-minimized-app. */
const OpenAppsContext = createContext<{
  apps: readonly OpenApp[];
  place: (element: HTMLElement | null) => void;
  /** Opens an app beside another one or over the whole space. False where it cannot open in a window. */
  openAs: (request: AppLaunchRequest, how: 'beside' | 'full') => boolean;
}>({
  apps: [],
  place: () => undefined,
  openAs: () => false,
});
export const useOpenApps = () => useContext(OpenAppsContext);

const appPanel = (urn: string) => document.querySelector<HTMLElement>(`[data-app-window="${CSS.escape(urn)}"]`);

/** `workspace` keeps every app in one place, for desktops that do not change when another page is shown. */
export function AppLauncherProvider({ children, workspace: fixed }: PropsWithChildren<{ workspace?: string }>) {
  const access = usePlatformAccess();
  const { restricted, apps, appsPending, appsFailed, status } = access;
  const desktop = useDesktopWindows();
  useIdlePreload(appWindowLayer.preload, desktop);
  const location = useLocation();
  const visited = desktopNavigation.find(({ path }) => location.pathname === path || location.pathname.startsWith(`${path}/`))?.path ?? '/dashboard';
  const section = fixed ?? visited;
  const { preferences, update } = useDesktopPreferences();
  const windowsEnabled = desktop && preferences.appLaunch.mode !== 'tab';
  const latestPreferences = useRef(preferences);
  latestPreferences.current = preferences;
  const { user, userSettings } = useAppContext();
  const recentStorageKey = `orbis-opened-apps-v1:${user.id}`;
  const [opened, setOpened] = useState<OpenedApps>(() => {
    try {
      return readOpenedApps(localStorage.getItem(recentStorageKey));
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(recentStorageKey, JSON.stringify(opened));
    } catch {
      /* App launch works with storage blocked. */
    }
  }, [opened, recentStorageKey]);
  const [state, dispatch] = useReducer(appWindowReducer, { windows: [], section });
  const {
    apps: pairedApps,
    pending: pairedPending,
    failed: pairedFailed,
  } = usePairedPlatformAccess(state.windows.some(({ request }) => request.urn.includes('/')));
  const permits = useCallback(
    (request: AppLaunchRequest) => allowsAppAddress({ restricted, apps, pairedApps }, request.urn, request.preferredUrl ?? request.launchUrl),
    [restricted, apps, pairedApps],
  );
  const permitsFrame = useCallback(
    (request: AppLaunchRequest) => allowsAppAddress({ restricted, apps, pairedApps }, request.urn, request.launchUrl),
    [restricted, apps, pairedApps],
  );
  const reportPrivateAccess = useCallback(
    (urn: string) =>
      toast.error(
        urn.includes('/')
          ? pairedPrivateAccessMessage(pairedApps.get(urn), pairedPending, pairedFailed, status)
          : privateAppAccessMessage(apps?.get(urn), appsPending, appsFailed, status),
      ),
    [apps, appsPending, appsFailed, pairedApps, pairedPending, pairedFailed, status],
  );
  useEffect(() => {
    const clear = () => dispatch({ type: 'reset-session' });
    window.addEventListener(endDesktopSessionEvent, clear);
    return () => window.removeEventListener(endDesktopSessionEvent, clear);
  }, []);
  const latestState = useRef(state);
  latestState.current = state;
  const launchableWindows = useMemo(
    () => (restricted ? state.windows.filter(({ request }) => permitsFrame(request)) : state.windows),
    [restricted, state.windows, permitsFrame],
  );
  const workspace = appWorkspace(state);
  const split =
    workspace.split && launchableWindows.some(({ request, status }) => request.urn === workspace.split?.anchor && status === 'visible')
      ? workspace.split
      : undefined;
  const [tray, setTray] = useState<HTMLElement | null>(null);
  const [detachedWindow, setDetachedWindow] = useState<string | null>(null);
  const ratio = workspace.ratio ?? 0.5;
  const area = useAppWindowArea();
  const origins = useRef(new Map<string, { bounds: DOMRect; opacity?: number }>());
  const openers = useRef(new Map<string, HTMLElement>());
  const minimized = useMemo(() => minimizedAppGroups(state), [state]);
  const trayButton = useCallback(
    (urn: string) =>
      [...(tray?.querySelectorAll<HTMLButtonElement>('[data-minimized-app]') ?? [])].find(
        (button) => button.dataset.minimizedApp === urn || Boolean(button.querySelector(trayMemberSelector(urn))),
      ),
    [tray],
  );
  const remember = useCallback(
    (request: AppLaunchRequest) => setOpened((previous) => rememberOpenedApp(previous, request.recentKey ?? request.urn, Date.now())),
    [],
  );
  const captureOpener = useCallback((urn: string) => {
    if (document.activeElement instanceof HTMLElement) openers.current.set(urn, document.activeElement);
  }, []);
  const planRestore = useCallback(
    (request: AppLaunchRequest, members: readonly AppLaunchRequest[]) =>
      permits(request) ? appRestorePlan(preferences.appLaunch, request, members.filter(permitsFrame), window.location.origin, desktop) : undefined,
    [desktop, preferences.appLaunch, permits, permitsFrame],
  );
  const launch = useCallback(
    (request: AppLaunchRequest, tab = false) => {
      if (!permits(request)) {
        reportPrivateAccess(request.urn);
        return true;
      }
      const group = minimizedAppGroups(latestState.current).find((members) => members.some((item) => item.request.urn === request.urn));
      const plan = planRestore(request, group?.map((item) => item.request) ?? []);
      if (!plan) return false;

      remember(request);
      if (tab || plan.mode === 'tab') {
        window.open(plan.url, '_blank', 'noopener,noreferrer');
        if (document.activeElement?.closest('.orbis-app-tray')) dockNavigationFocusTarget()?.focus({ preventScroll: true });
        dispatch({ type: 'remove', urn: request.urn });
        origins.current.delete(request.urn);
        openers.current.delete(request.urn);
      } else {
        const existing = latestState.current.windows.find((item) => item.request.urn === request.urn);
        if (existing && !permitsFrame(existing.request)) dispatch({ type: 'remove', urn: request.urn });
        if (existing?.status !== 'visible' || !permitsFrame(existing.request)) publishThemeSound('window.open');
        for (const member of plan.requests) {
          if (member.urn !== request.urn) remember(member);
          captureOpener(member.urn);
          const flying = latestState.current.windows.some((item) => item.request.urn === member.urn && item.status === 'minimizing');
          const panel = flying ? appPanel(member.urn) : null;
          const body = panel?.querySelector('.app-launcher-body');
          const origin = (panel ?? trayButton(member.urn))?.getBoundingClientRect();
          // Called back while it still flies, a window turns round where it is.
          if (origin) origins.current.set(member.urn, { bounds: origin, ...(body && { opacity: Number(getComputedStyle(body).opacity) }) });
          else origins.current.delete(member.urn);
        }
        dispatch({ type: 'open', request: { ...request, launchUrl: plan.url }, restorePair: group?.length === 2 ? plan.restorePair : undefined });
      }
      return true;
    },
    [planRestore, remember, trayButton, captureOpener, permits, permitsFrame, reportPrivateAccess],
  );
  const { openApp, confirmation } = useReviewedAppLaunch(launch);
  useEffect(() => {
    const launch = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const request = event.detail as AppLaunchRequest | undefined;
      if (request && typeof request.urn === 'string' && typeof request.name === 'string' && openApp(request)) event.preventDefault();
    };
    window.addEventListener(appLaunchEvent, launch);
    return () => window.removeEventListener(appLaunchEvent, launch);
  }, [openApp]);
  const restoreFocus = (urn: string, preferTray = false) => {
    const opener = openers.current.get(urn);
    requestAnimationFrame(() => {
      const surviving = document.querySelector<HTMLElement>('.orbis-app-launcher:not([hidden]):not([inert]) .app-launcher-bar');
      const target =
        document.querySelector<HTMLElement>('.app-split-picker:not([inert]) input') ??
        (preferTray ? trayButton(urn) : null) ??
        surviving ??
        (opener?.isConnected && !opener.closest('[hidden],[inert]') ? opener : null) ??
        dockNavigationFocusTarget();
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    });
  };
  const remove = (urn: string, completed = false) => {
    if (completed && !latestState.current.windows.some((item) => item.request.urn === urn && item.status === 'closing')) return;
    dispatch({ type: completed ? 'closed' : 'remove', urn });
    restoreFocus(urn);
    origins.current.delete(urn);
    openers.current.delete(urn);
  };
  useLayoutEffect(() => {
    if (!windowsEnabled) return;
    for (const item of latestState.current.windows) {
      const leaving = item.status === 'visible' && item.section !== section;
      const returning = item.section === section && item.automatic && ['minimizing', 'minimized'].includes(item.status);
      if (!leaving && !returning) continue;
      const panel = appPanel(item.request.urn);
      const moving = leaving || item.status === 'minimizing';
      const origin = moving && panel ? panel : trayButton(item.request.urn);
      if (origin)
        origins.current.set(item.request.urn, {
          bounds: origin.getBoundingClientRect(),
          opacity: moving ? Number(getComputedStyle(origin).opacity) : 0.35,
        });
    }
    dispatch({ type: 'visit', section });
  }, [windowsEnabled, section, trayButton]);

  useEffect(() => {
    if (windowsEnabled) return;
    if (document.activeElement instanceof Element && document.activeElement.closest('.orbis-app-launcher,.orbis-app-tray,.app-split-picker'))
      dockNavigationFocusTarget()?.focus({ preventScroll: true });
    dispatch({ type: 'hide' });
  }, [windowsEnabled]);
  const saveBounds = (urn: string, bounds: DesktopWindowBounds) => {
    const current = latestPreferences.current;
    const next = {
      ...current,
      appLaunch: { ...current.appLaunch, apps: { ...current.appLaunch.apps, [urn]: { ...current.appLaunch.apps[urn], bounds } } },
    };
    latestPreferences.current = next;
    update({ appLaunch: next.appLaunch });
  };
  const flightTarget = (urn: string) => {
    const button = trayButton(urn);
    return button && (dockTraySlot(button) ?? button.getBoundingClientRect());
  };
  const minimizedApps = useMemo(
    () =>
      desktop && minimized.length > 0 ? (
        <fieldset ref={setTray} className="orbis-app-tray" aria-label="Minimized apps">
          <ul className="app-tray-list">
            {minimized.map((members, index) => {
              const { request, status } = members[0];
              const grouped = members.length > 1;
              const requests = members.map((item) => item.request);
              const names = requests.map((member) => member.name).join(' and ');
              const plan = planRestore(request, requests);
              const restoreLabel =
                plan?.mode === 'tab'
                  ? `Open ${request.name} in new tab`
                  : plan?.restorePair
                    ? `Restore ${names} in split screen`
                    : `Restore ${request.name}`;
              return (
                <li key={request.urn} className="app-tray-item">
                  <Button
                    className="app-tray-restore"
                    data-minimized-app={request.urn}
                    data-flying={(!grouped && status === 'minimizing') || undefined}
                    aria-label={restoreLabel}
                    onClick={() => openApp(request)}
                  >
                    {grouped ? (
                      <span className="app-tray-pair" aria-hidden="true">
                        {members.map(({ request: member, status: memberStatus }) => (
                          <span key={member.urn} data-tray-member={member.urn} data-flying={memberStatus === 'minimizing' || undefined}>
                            <AppLogo urn={member.urn} url={member.logoUrl} size={15} />
                          </span>
                        ))}
                      </span>
                    ) : (
                      <AppLogo urn={request.urn} url={request.logoUrl} size={40} />
                    )}
                  </Button>
                  <Button
                    className="app-tray-close"
                    size="icon"
                    aria-label={`Close ${names}`}
                    onClick={() =>
                      discardThen(requests, () => {
                        const next = minimized[index + 1] ?? minimized[index - 1];
                        const target = next ? trayButton(next[0].request.urn) : dockNavigationFocusTarget();
                        const urns = members.map((item) => item.request.urn);
                        dispatch({ type: 'remove-group', urns });
                        for (const urn of urns) {
                          origins.current.delete(urn);
                          openers.current.delete(urn);
                        }
                        target?.focus({ preventScroll: true });
                      })
                    }
                  >
                    <IconX size={12} stroke={2.6} aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
          </ul>
        </fieldset>
      ) : null,
    [desktop, minimized, trayButton, openApp, planRestore],
  );
  const openApps = useMemo(
    () => ({
      place: setTray,
      apps: launchableWindows
        .filter(({ status }) => status !== 'closing')
        .map(({ request, status, mode }): OpenApp => {
          const visible = status === 'visible';
          return {
            urn: request.urn,
            name: request.name,
            logoUrl: request.logoUrl,
            visible,
            show: () => {
              if (!visible) return void openApp(request);
              raiseWindow(`app:${request.urn}`);
              dispatch({ type: 'focus', urn: request.urn });
            },
            minimise: () => {
              if (!visible) return;
              publishThemeSound('window.minimise');
              dispatch({ type: 'minimize', urn: request.urn });
            },
            maximised: mode === 'maximized',
            maximise: (maximised) => {
              publishThemeSound(maximised ? 'window.maximise' : 'window.restore');
              dispatch({ type: 'place', urn: request.urn, mode: maximised ? 'maximized' : 'floating' });
            },
            reload: () => window.dispatchEvent(new CustomEvent(reloadAppEvent, { detail: request.urn })),
            close: () =>
              discardThen([request], () => {
                publishThemeSound('window.close');
                dispatch({ type: 'close', urn: request.urn });
              }),
          };
        }),
      openAs: (request: AppLaunchRequest, how: 'beside' | 'full') => {
        if (planRestore(request, [])?.mode !== 'window' || !openApp(request)) return false;
        const partner = [...launchableWindows].reverse().find(({ request: { urn }, status }) => urn !== request.urn && status === 'visible');
        dispatch({
          type: 'place',
          urn: request.urn,
          mode: how === 'full' ? 'maximized' : 'right',
          ...(how === 'beside' && partner && { partner: partner.request.urn }),
        });
        return true;
      },
    }),
    [launchableWindows, openApp, planRestore],
  );
  return (
    <AppEmbeddingProvider>
      <OpenedAppsContext.Provider value={opened}>
        <AppLauncherContext.Provider value={openApp}>
          <AppTrayContext.Provider value={minimizedApps}>
            <OpenAppsContext.Provider value={openApps}>{children}</OpenAppsContext.Provider>
            {confirmation}
            {launchableWindows.length > 0 && typeof document !== 'undefined' ? (
              <Suspense fallback={null}>
                <AppWindowLayer
                  launchableWindows={launchableWindows}
                  state={state}
                  workspace={workspace}
                  windowsEnabled={windowsEnabled}
                  desktop={desktop}
                  section={section}
                  area={area}
                  split={split}
                  ratio={ratio}
                  detachedWindow={detachedWindow}
                  serverName={preferences.serverName}
                  internalIp={userSettings.internalIp}
                  localDomain={userSettings.localDomain}
                  sslPort={userSettings.sslPort}
                  appLaunch={preferences.appLaunch}
                  origins={origins}
                  trayReady={Boolean(tray)}
                  flightTarget={flightTarget}
                  trayButton={trayButton}
                  pairedApps={pairedApps}
                  permits={permits}
                  permitsFrame={permitsFrame}
                  reportPrivateAccess={reportPrivateAccess}
                  remember={remember}
                  restoreFocus={restoreFocus}
                  remove={remove}
                  saveBounds={saveBounds}
                  setDetachedWindow={setDetachedWindow}
                  dispatch={dispatch}
                />
              </Suspense>
            ) : null}
          </AppTrayContext.Provider>
        </AppLauncherContext.Provider>
      </OpenedAppsContext.Provider>
    </AppEmbeddingProvider>
  );
}
