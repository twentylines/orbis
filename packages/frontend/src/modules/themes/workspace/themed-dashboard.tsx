import { lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { NavigationType, UNSAFE_DataRouterContext, UNSAFE_LocationContext } from 'react-router';
import { IconLogout } from '@tabler/icons-react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { getAppOptions } from '@/api-client/@tanstack/react-query.gen';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { RestartUpdateCover, useLogout } from '@/components/layouts/dashboard/session';
import { useStartupComplete } from '@/components/startup/startup-boundary';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import { AppLauncherProvider, MinimizedApps } from '@/desktop/app-launcher';
import { useAppWindowArea } from '@/desktop/app-window-area';
import { ClusterConnection, ClusterProvider } from '@/desktop/cluster';
import { CommandSearch } from '@/desktop/command-search';
import { confirmDiscard } from '@/desktop/confirmation';
import { DesktopTaskLink } from '@/desktop/desktop-task-link';
import { HostUpdateProvider } from '@/desktop/host-update-watch';
import type { CategoryView } from '@/desktop/page-frame';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useTabFocus } from '@/desktop/use-tab-focus';
import { DesktopWallpaper } from '@/desktop/wallpaper';
import { startWindowStack, useTopWindow } from '@/desktop/window-stack';
import { ErrorBoundary } from 'react-error-boundary';
import { AskAppContext, ShellActionsContext, type AppQuestion, type ShellActions } from '@/modules/widgets/template-actions';
import { leavingForGood } from '@/lib/departure';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { CoreInstallProvider } from '@/modules/updates/pages/core-install-notice';
import { assistantConversation, assistantEvent, assistantNow, assistantQuestion, assistantReport } from '@/modules/assistant/assistant-access';
import { AskCaller } from '@/modules/ask/ask-caller';
import { fillAskWindow } from '@/modules/ask/ask-window';
import type { Look } from '../active-look';
import { appTitle, pageDetails, pageIds, windowTarget, type PageId } from './page-registry';
import { pageRoutes, startWith } from './page-routes';
import { PageWindow } from './page-window';
import { useOpenPageMark } from './current-page';
import { ProgressWindows, taskAppName } from '../progress/progress-windows';
import { progressTitle } from '../progress/progress-view';
import { progressStack, toggleProgress, useProgressWindows } from '../progress/progress-store';
import { EndSession } from '../shell/power-question';
import { createPageWorkspace, pageOfStack, type BrowserRouter, type PageWindow as PageWindowState, type PageWorkspace } from './page-workspace';
import { useWindowMotion } from './window-motion';
import { useWorkspaceActions } from './workspace-actions';
import { soundOfChange } from './window-sounds';
import { followSheets } from './responsive-windows';
import { takeFirst } from '../first-address';
import { cameFromReload, createWindowStore } from './window-store';
import '@/desktop/category-styles.css';
import '@/components/layouts/dashboard/layout.css';
import '@/desktop/density.css';
import './workspace.css';

const AppQuestions = lazy(() => import('../shell/app-questions'));

const categoriesOf = (look: Look, page: PageId): CategoryView =>
  typeof look.categories === 'string' ? look.categories : (look.categories[page] ?? 'cards');

export default function ThemedDashboard({ look }: { look: Look }) {
  const { sessionEpoch } = useUserContext();
  const { loggingOff, handleLogout } = useLogout();
  const startupComplete = useStartupComplete();
  const { preferences, resolvedMode } = useDesktopPreferences();
  const { workspace, windows } = usePageWorkspace(look);
  useTabFocus();
  useWindowMotion(look.theme?.motion);
  useEffect(() => {
    const ask = (event: Event) => {
      fillAskWindow(assistantQuestion(event), {
        conversation: assistantConversation(event),
        now: assistantNow(event),
        report: assistantReport(event),
      });
      workspace.openPage('assistant');
    };
    window.addEventListener(assistantEvent, ask);
    return () => window.removeEventListener(assistantEvent, ask);
  }, [workspace]);
  const logOut = async () => {
    if (await workspace.mayLeave()) await handleLogout();
  };
  return (
    <WorkspacePlace workspace={workspace}>
      <HostUpdateProvider suspended={loggingOff} desktopReady={startupComplete}>
        <CoreInstallProvider session={sessionEpoch} suspended={loggingOff}>
          <ClusterProvider>
            <AppLauncherProvider workspace="desktop">
              <div
                part="desktop"
                className="desktop orbis-theme page-workspace"
                data-session-state={loggingOff ? 'logging-out' : undefined}
                data-desktop-preset={preferences.preset}
                data-desktop-mode={resolvedMode}
                data-desktop-density={preferences.density}
                data-desktop-wallpaper={preferences.wallpaper}
              >
                <DesktopWallpaper />
                <OpenPageMark on={look.theme !== undefined} />
                <Around look={look} workspace={workspace} windows={windows} ending={loggingOff} logOut={logOut}>
                  <Windows look={look} workspace={workspace} windows={windows} />
                </Around>
                {loggingOff ? null : <RestartUpdateCover />}
              </div>
            </AppLauncherProvider>
          </ClusterProvider>
        </CoreInstallProvider>
      </HostUpdateProvider>
    </WorkspacePlace>
  );
}

/** It reads the address of the window in use, which is only known inside of the workspace. */
function OpenPageMark({ on }: { on: boolean }) {
  useOpenPageMark(on);
  return null;
}

const unsavedMessage = (titles: readonly string[]) =>
  titles.length === 1 ? `${titles[0]} has changes that are not saved.` : `${titles.length} windows have changes that are not saved.`;

function usePageWorkspace(look: Look) {
  const { id: userId } = useAppContext().user;
  const [store] = useState(() => createWindowStore(userId));
  const now = useRef(look);
  now.current = look;
  const [workspace] = useState(() =>
    createPageWorkspace({
      routes: pageRoutes,
      opensInWindows: (page) => categoriesOf(now.current, page) === 'windows',
      names: () => now.current.theme?.windows ?? {},
      fills: () => now.current.fills === true,
      ask: (titles) => confirmDiscard(unsavedMessage(titles)),
      store,
    }),
  );
  const browser = useContext(UNSAFE_DataRouterContext)?.router;
  if (!browser) throw new Error('Page windows need the router of the document.');
  useLayoutEffect(startWindowStack, []);
  useLayoutEffect(followSheets, []);
  useLayoutEffect(() => {
    const forget = startWith(window.location.pathname + window.location.search, browser.state.loaderData);
    const endStore = store.start();
    const detach = workspace.attach(browser as unknown as BrowserRouter, { reloaded: cameFromReload(), start: takeFirst() });
    const first = workspace.read()[0]?.handle.router;
    const stop = first?.subscribe(({ initialized, navigation }) => {
      if (initialized && navigation.state === 'idle') forget();
    });
    return () => {
      stop?.();
      forget();
      detach();
      endStore();
    };
  }, [workspace, browser, store]);
  useEffect(() => {
    const follow = (event: MouseEvent) => followLink(event, workspace);
    document.addEventListener('click', follow);
    return () => document.removeEventListener('click', follow);
  }, [workspace]);
  const windows = useSyncExternalStore(workspace.subscribe, workspace.read, workspace.read);
  useAppNames(workspace, windows);
  return { workspace, windows };
}

/** The window of one app carries its name as soon as it is known. */
function useAppNames(workspace: PageWorkspace, windows: readonly PageWindowState[]) {
  const unnamed = windows.filter(({ app, title }) => app && title.includes(appTitle));
  const found = useQueries({
    queries: unnamed.map(({ app = '' }) => {
      const parts = app.split('/').map(decodeURIComponent).reverse();
      return { ...getAppOptions({ path: { urn: parts[1] ? parts.join(':') : `${parts[0]}:_user` } }), retry: false, staleTime: 15_000 };
    }),
  });
  useEffect(() => {
    for (const [at, { data, isError }] of found.entries()) {
      const { key, app = '', title } = unnamed[at] as PageWindowState;
      if (data || isError) workspace.named(key, title.replace(appTitle, data?.info.name ?? decodeURIComponent(app.split('/').at(-1) ?? app)));
    }
  });
}

/** An ordinary link to an Orbis page would load the document again and end every window. */
export function followLink(event: MouseEvent, workspace: Pick<PageWorkspace, 'navigate'>) {
  if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target instanceof Element ? event.target.closest('a') : null;
  if (!link?.href || link.hasAttribute('download') || (link.target && link.target !== '_self') || link.getAttribute('href')?.startsWith('#')) return;
  const url = new URL(link.href);
  if (url.origin !== window.location.origin || !windowTarget(url, () => false)) return;
  event.preventDefault();
  void workspace.navigate({ pathname: url.pathname, search: url.search, hash: url.hash });
}

/** Bars, search and menus outside of the windows see the address of the window in use. */
function WorkspacePlace({ workspace, children }: { workspace: PageWorkspace; children: ReactNode }) {
  const place = useSyncExternalStore(workspace.subscribe, workspace.place, workspace.place);
  const value = useMemo(
    () => ({ location: { ...place, state: null, key: place.pathname + place.search + place.hash }, navigationType: NavigationType.Push }),
    [place],
  );
  return <UNSAFE_LocationContext.Provider value={value as never}>{children}</UNSAFE_LocationContext.Provider>;
}

function Windows({ look, workspace, windows }: { look: Look; workspace: PageWorkspace; windows: readonly PageWindowState[] }) {
  const area = useAppWindowArea();
  const views = useMemo(() => Object.fromEntries(pageIds.map((page) => [page, categoriesOf(look, page)])) as Record<PageId, CategoryView>, [look]);
  const front = useSyncExternalStore(workspace.subscribe, workspace.front, workspace.front);
  const unsaved = useSyncExternalStore(workspace.subscribe, workspace.unsaved, workspace.unsaved);
  const heard = useRef(windows);
  useEffect(() => {
    const sound = soundOfChange(heard.current, windows);
    heard.current = windows;
    if (sound) publishThemeSound(sound);
  }, [windows]);
  useEffect(() => {
    if (!unsaved) return;
    const hold = (event: BeforeUnloadEvent) => {
      if (!leavingForGood()) event.preventDefault();
    };
    window.addEventListener('beforeunload', hold);
    return () => window.removeEventListener('beforeunload', hold);
  }, [unsaved]);
  return windows.map((window) => (
    <PageWindow
      key={window.instance}
      window={window}
      workspace={workspace}
      area={area}
      categories={views[window.page]}
      {...(look.fills && { fills: true, front: window.key === front })}
    />
  ));
}

/** The bars around the windows. When those of a theme break, the plain ones take their place and every window stays as it is. */
export function Around({
  look,
  workspace,
  windows,
  ending,
  logOut,
  children,
}: {
  look: Look;
  workspace: PageWorkspace;
  windows: readonly PageWindowState[];
  ending: boolean;
  logOut: () => Promise<void>;
  children?: ReactNode;
}) {
  const [question, askApp] = useState<AppQuestion>();
  const shared = useWorkspaceActions(workspace, windows);
  const [asked, ask] = useState(false);
  const [broken, setBroken] = useState<unknown>();
  const leave = useRef(logOut);
  leave.current = logOut;
  const actions = useMemo<ShellActions>(() => ({ ...shared, 'log-out': () => void leave.current(), power: () => ask(true) }), [shared]);
  const Shell = look.theme?.shell;
  return (
    <AskAppContext value={askApp}>
      <ShellActionsContext value={actions}>
        {Shell && broken !== Shell ? (
          <ErrorBoundary
            key={look.theme?.identity}
            fallback={null}
            onError={(error) => {
              console.error('The bars of this theme broke, so Orbis draws its own.', error);
              setBroken(() => Shell);
            }}
          >
            <Shell workspace={workspace} windows={windows} ending={ending} />
          </ErrorBoundary>
        ) : (
          <>
            <div className="page-window-area" data-window-area id="desktop-content" />
            <Taskbar workspace={workspace} disabled={ending} onLogout={() => void logOut()} />
          </>
        )}
        {children}
        <ProgressWindows look={look} />
        <AskCaller />
        {asked ? <EndSession Box={look.theme?.power} close={() => ask(false)} logOut={() => void logOut()} /> : null}
        {question ? (
          <Suspense fallback={null}>
            <AppQuestions question={question} close={() => askApp(undefined)} />
          </Suspense>
        ) : null}
      </ShellActionsContext>
    </AskAppContext>
  );
}

function Taskbar({ workspace, disabled, onLogout }: { workspace: PageWorkspace; disabled: boolean; onLogout: () => void }) {
  const windows = useSyncExternalStore(workspace.subscribe, workspace.read, workspace.read);
  const front = useTopWindow();
  const top = pageOfStack(front);
  const client = useQueryClient();
  const operations = useProgressWindows();
  return (
    <nav part="taskbar" className="page-taskbar" aria-label="Main navigation">
      <OrbisLogo size={22} />
      <ul className="page-taskbar-pages">
        {pageIds.map((page) => {
          const details = pageDetails(page);
          return details ? (
            <li key={page}>
              <button type="button" aria-label={`Open ${details.label}`} onClick={() => workspace.openPage(page)}>
                <details.Icon size={18} stroke={1.8} aria-hidden="true" />
              </button>
            </li>
          ) : null;
        })}
      </ul>
      <ul className="page-taskbar-tasks" aria-label="Open windows">
        {windows.map((window) => (
          <li key={window.key}>
            <button
              type="button"
              part="taskbar.task"
              data-active={top === window.key}
              data-minimised={window.minimised || undefined}
              aria-pressed={top === window.key}
              onClick={() => workspace.toggle(window.key)}
            >
              {window.title}
            </button>
          </li>
        ))}
        {operations.map(({ id, task, minimised }) => (
          <li key={id}>
            <button
              type="button"
              part="taskbar.task"
              data-task={progressStack(id)}
              data-active={front === progressStack(id)}
              data-minimised={minimised || undefined}
              aria-pressed={front === progressStack(id)}
              onClick={() => toggleProgress(id)}
            >
              {progressTitle(task, taskAppName(client, task))}
            </button>
          </li>
        ))}
      </ul>
      <MinimizedApps />
      <div part="tray" className="page-taskbar-tray">
        <DesktopTaskLink />
        <CommandSearch />
        <ClusterConnection />
        <button type="button" aria-label="Log out" disabled={disabled} onClick={onLogout}>
          <IconLogout size={18} aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}
