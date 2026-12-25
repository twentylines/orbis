import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { IconLogout } from '@tabler/icons-react';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { RestartUpdateCover, useLogout } from '@/components/layouts/dashboard/session';
import { useStartupComplete } from '@/components/startup/startup-boundary';
import { useUserContext } from '@/context/user-context';
import { AppLauncherProvider, MinimizedApps } from '@/desktop/app-launcher';
import { useAppWindowArea } from '@/desktop/app-window-area';
import { ClusterConnection, ClusterProvider, ClusterSwitcher } from '@/desktop/cluster';
import { CommandSearch } from '@/desktop/command-search';
import { confirmDiscard } from '@/desktop/confirmation';
import { DesktopTaskLink } from '@/desktop/desktop-task-link';
import { HostUpdateProvider } from '@/desktop/host-update-watch';
import type { CategoryView } from '@/desktop/page-frame';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useTabFocus } from '@/desktop/use-tab-focus';
import { DesktopWallpaper } from '@/desktop/wallpaper';
import { startWindowStack, useTopWindow } from '@/desktop/window-stack';
import { CoreInstallProvider } from '@/modules/updates/pages/core-install-notice';
import type { Look } from '../active-look';
import { pageDetails, pageIds, pagePath, type PageId } from './page-registry';
import { pageRoutes } from './page-routes';
import { PageWindow } from './page-window';
import { createPageWorkspace, pageOfStack, type PageWorkspace } from './page-workspace';
import { followSheets } from './responsive-windows';
import '@/desktop/category-styles.css';
import '@/components/layouts/dashboard/layout.css';
import '@/desktop/density.css';
import './workspace.css';

const categoriesOf = (look: Look, page: PageId): CategoryView =>
  typeof look.categories === 'string' ? look.categories : (look.categories[page] ?? 'cards');

export default function ThemedDashboard({ look }: { look: Look }) {
  const { sessionEpoch } = useUserContext();
  const { loggingOff, handleLogout } = useLogout();
  const startupComplete = useStartupComplete();
  const { preferences, resolvedMode } = useDesktopPreferences();
  useTabFocus();
  useLayoutEffect(startWindowStack, []);
  useLayoutEffect(followSheets, []);
  return (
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
              <Workspace key={look.id} look={look} disabled={loggingOff} onLogout={() => void handleLogout()} />
              {loggingOff ? null : <RestartUpdateCover />}
            </div>
          </AppLauncherProvider>
        </ClusterProvider>
      </CoreInstallProvider>
    </HostUpdateProvider>
  );
}

function usePageWorkspace(look: Look) {
  const [workspace] = useState(() =>
    createPageWorkspace({
      routes: pageRoutes,
      opensInWindows: (page) => categoriesOf(look, page) === 'windows',
      ask: ({ title }) => confirmDiscard(`${title} has changes that are not saved.`),
    }),
  );
  const navigate = useNavigate();
  const location = useLocation();
  workspace.setNavigate(navigate);
  useLayoutEffect(() => workspace.mainMoved(location), [workspace, location]);
  useEffect(() => () => workspace.dispose(), [workspace]);
  const windows = useSyncExternalStore(workspace.subscribe, workspace.read, workspace.read);
  return { workspace, windows };
}

function Workspace({ look, disabled, onLogout }: { look: Look; disabled: boolean; onLogout: () => void }) {
  const { workspace, windows } = usePageWorkspace(look);
  const area = useAppWindowArea();
  const views = useMemo(() => Object.fromEntries(pageIds.map((page) => [page, categoriesOf(look, page)])) as Record<PageId, CategoryView>, [look]);
  const unsaved = windows.some((window) => window.unsaved);
  useEffect(() => {
    if (!unsaved) return;
    const hold = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', hold);
    return () => window.removeEventListener('beforeunload', hold);
  }, [unsaved]);
  return (
    <>
      <div className="page-window-area" data-window-area id="desktop-content">
        {windows.map((window) => (
          <PageWindow key={window.key} window={window} workspace={workspace} area={area} categories={views[window.page]} />
        ))}
      </div>
      <Taskbar workspace={workspace} disabled={disabled} onLogout={onLogout} />
    </>
  );
}

function Taskbar({ workspace, disabled, onLogout }: { workspace: PageWorkspace; disabled: boolean; onLogout: () => void }) {
  const windows = useSyncExternalStore(workspace.subscribe, workspace.read, workspace.read);
  const top = pageOfStack(useTopWindow());
  return (
    <nav part="taskbar" className="page-taskbar" aria-label="Main navigation">
      <OrbisLogo size={22} />
      <ul className="page-taskbar-pages">
        {pageIds.map((page) => {
          const details = pageDetails(page);
          return details ? (
            <li key={page}>
              <button
                type="button"
                aria-label={`Open ${details.label}`}
                onClick={() => workspace.open({ pathname: pagePath(page), search: '', hash: '' })}
              >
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
      </ul>
      <MinimizedApps />
      <div part="tray" className="page-taskbar-tray">
        <DesktopTaskLink />
        <CommandSearch />
        <ClusterConnection />
        <ClusterSwitcher />
        <button type="button" aria-label="Log out" disabled={disabled} onClick={onLogout}>
          <IconLogout size={18} aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}
