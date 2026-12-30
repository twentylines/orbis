import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { AppLogo } from '@/components/app-logo/app-logo';
import { useDesktopPreferences, type WidgetId } from '@/desktop/preferences';
import { containerHealthView } from '@/desktop/container-health';
import { useContainerTelemetry } from '@/desktop/containers';
import { DockerHealth } from '@/components/docker-health/docker-health';
import { useAppLauncher } from '@/desktop/app-launcher';
import { appDestinations } from '@/desktop/app-destinations';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { appOpeningMode, primaryAppAddress } from '@/desktop/app-opening';
import { useBlockedAppEmbeds } from '@/desktop/app-embedding';
import { AppTabIndicator } from '@/desktop/app-tab-indicator';
import { useAppContext } from '@/context/app-context';
import { usePageArrangement } from '@/desktop/page-modules';
import { homeSections } from './home-sections';
import { useTasks, taskIsActive, taskLabels, taskStates } from '@/desktop/tasks';
import { IconApps, IconSettings, IconDownload, IconPencil, IconPlus } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import './dashboard.css';
import { HomeAppTile } from '@/desktop/home-app-tile';
import { ClusterContext } from '@/desktop/cluster-context';
import { PastTime } from '@/desktop/past-time';
import { pairedPinIsGone, useClusterApps, usePairedServers } from '@/desktop/paired-apps';

import { homeApps } from '@/desktop/workspace-apps';
import { workspaceEditingEvent } from '@/desktop/workspace-layout';

import { HomeSystemStatus } from '../components/home-system-status';
import { HomeAttention } from '../components/home-attention';
import { HomeGreeting } from './home-greeting';
import './home-heading.css';
import { HomeApplicationsHeading } from './home-applications-heading';
import { createLazy } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';
import { homeItem, isHomeCard } from '@/modules/widgets/home-cards';
import { useWidgetPlace } from '@/modules/widgets/widget-data';
import { Widget } from '@/modules/widgets/widget-view';
import { columnsFor, type HomeDraft, homeItems, shapeIn, viewTiles, plainTiles } from '../home/home-content';
import { readingOrder } from '../home/home-layout';
import { forgetPlaces, tilesOnScreen, useHomePlaces, useHomeView } from '../home/home-room';
import type { SavedHome } from '../home/editor/home-save';

const homeEditor = createLazy(
  () => import('../home/editor/home-editor'),
  ({ HomeEditor }) => HomeEditor,
);
type Editing = {
  start: HomeDraft;
  saved: SavedHome;
  draft: HomeDraft;
  view: 'wide' | 'middle' | 'phone';
  columns: number;
  active: boolean;
  begin?: 'drawer' | 'apps';
};

export default function Dashboard({ focusOnMount = false }: { focusOnMount?: boolean }) {
  const openApp = useAppLauncher();
  const arrangement = usePageArrangement('home');
  const access = usePlatformAccess();
  const blockedEmbeds = useBlockedAppEmbeds();
  const { userSettings, user } = useAppContext();
  const startedKey = `orbis-home-started-v1:${user.id}`;
  const [hasStarted, setHasStarted] = useState(() => {
    try {
      return localStorage.getItem(startedKey) === '1';
    } catch {
      return false;
    }
  });
  const heading = useRef<HTMLHeadingElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const editToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusOnMount) heading.current?.focus({ preventScroll: true });
  }, [focusOnMount]);
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const { preferences } = useDesktopPreferences();
  const [editor, setEditor] = useState<Editing>();
  const [settled, setSettled] = useState(false);
  const editing = editor?.active === true;
  const workspace = editor?.draft.workspace ?? preferences.workspace;
  const home = useWidgetPlace('home', editor?.draft.widgets);
  const widgetsHere = editor?.draft.widgets ?? home.content.widgets;
  const placedWidgets = new Map(home.placed.map((placed) => [homeItem(placed), placed]));
  const live = useHomeView(grid);
  const view = editor?.view ?? live.view;
  const roomy = view === 'wide';
  const items = editor ? readingOrder(editor.draft.tiles) : homeItems(workspace, home.content);
  const arrangedView = editor ? undefined : workspace.grid?.[view];
  const beside = roomy && items.includes('activity') && items.length > 1;
  const columns = editor?.columns ?? (roomy ? (arrangedView?.columns ?? (beside ? 6 : 4)) : columnsFor(live.width));
  const shape = shapeIn({ workspace, widgets: widgetsHere }, columns);
  const tiles = arrangedView
    ? viewTiles(arrangedView, columns, items)
    : !editor && widgetsHere.length
      ? plainTiles(items, columns, roomy, shape)
      : undefined;
  useHomePlaces(grid, columns, tiles, shape);
  const isGrid = Boolean(editor || tiles);
  const order = tiles ? tiles.map(({ id }) => id) : items;
  const statusVisible = order.includes('activity');
  const apps = useQuery({ ...getInstalledAppsOptions(), staleTime: 15000, refetchInterval: 15000 });
  const containers = useContainerTelemetry(statusVisible ? 'home' : 'health', true, containerHealthView);
  const tasks = useTasks();

  const cluster = useContext(ClusterContext);
  // Whoever may manage the other servers has their apps beside the own ones. A member shows what is pinned of its main server.
  // A backup only knows the pinned ones.
  const past = useContext(PastTime) !== null;
  const sharesApps = !past && workspace.showAllApps && cluster?.data?.role === 'admin';
  const pairedPins = workspace.pinnedApps.some((pin) => pin.includes('/'));
  const pairedLists = useClusterApps(usePairedServers(), { needed: sharesApps || pairedPins || editing });
  const pairedApps = new Map(pairedLists.flatMap(({ apps }) => apps).map((app) => [app.key, app]));

  const { installed, running, attentionApps } = useMemo(() => {
    const installed = apps.data?.installed.filter(({ info }) => info.available) ?? [];
    return {
      installed,
      running: installed.filter(({ app }) => app.status === 'running').length,
      attentionApps: installed.filter(
        ({ app, metadata }) =>
          app.status === 'stopped' || (Number(app.version) < Number(metadata.latestVersion) && app.ignoredVersion !== metadata.latestVersion),
      ),
    };
  }, [apps.data]);
  const usedHome = (apps.data?.installed.length ?? 0) > 0 || (tasks.data?.tasks.length ?? 0) > 0;
  const checkingFirstHome = apps.data?.installed.length === 0 && !hasStarted && !usedHome && tasks.isPending;
  useEffect(() => {
    if (!usedHome || hasStarted) return;
    setHasStarted(true);
    try {
      localStorage.setItem(startedKey, '1');
    } catch {
      // Installed apps and task history still suppress the first-run card when storage is unavailable.
    }
  }, [usedHome, hasStarted, startedKey]);
  const unhealthy = new Set(
    (containers.data?.available && !containers.isError ? containers.data.containers : [])
      .filter((item) => item.health === 'unhealthy' && item.appUrn)
      .map((item) => item.appUrn),
  ).size;
  const activeTasks = tasks.data?.tasks.filter(taskIsActive) ?? [];

  const pinned = new Set(workspace.pinnedApps);
  const sharedApps = sharesApps ? [...pairedApps.values()].filter(({ entry }) => entry.info.available) : [];
  const homeIds = homeApps(
    [
      ...installed.map(({ info }) => info.urn),
      ...[...pairedApps.values()].filter((app) => pinned.has(app.key) || sharedApps.includes(app)).map(({ key }) => key),
    ].map((urn) => ({ info: { urn } })),
    workspace.pinnedApps,
    workspace.showAllApps,
  ).map(({ info }) => info.urn);
  const installedById = new Map(installed.map((entry) => [entry.info.urn, entry]));

  const userId = user.id;
  const edit = async (begin?: 'drawer' | 'apps') => {
    const [stored] = await Promise.all([import('../home/editor/home-save').catch(() => undefined), homeEditor.preload()]);
    const element = grid.current;
    if (!element || !stored) return;
    if (editor) return setEditor({ ...editor, active: true });
    const { widgets } = home.content;
    const start: HomeDraft = {
      workspace,
      widgets,
      tiles: tilesOnScreen(element, columns, shape, tiles),
      toolbar: preferences.toolbarOrder,
    };
    const saved = { workspace, places: home.content };
    setSettled(true);
    setEditor({
      start,
      saved,
      draft: stored.keptDraft(userId, view, columns, saved) ?? start,
      view,
      columns,
      active: true,
      ...(begin && { begin }),
    });
  };
  // Another number of columns is another arrangement. What was changed is kept in the browser until this one is back.
  const moved = editor && (live.view !== editor.view || (editor.view === 'middle' && columnsFor(live.width) !== editor.columns));
  useEffect(() => {
    if (moved) setEditor(undefined);
  }, [moved]);
  const wantsEditor = new URLSearchParams(search).has('edit');
  const loaded = (home.ready || home.problem !== null) && !apps.isPending;
  // biome-ignore lint/correctness/useExhaustiveDependencies: The address opens the editor once, as soon as there is a Home to change.
  useEffect(() => {
    if (wantsEditor && loaded) void edit();
  }, [wantsEditor, loaded]);
  const changeDraft = useCallback((draft: HomeDraft) => setEditor((now) => now && { ...now, draft }), []);
  const endEditing = () => setEditor((now) => now && { ...now, active: false });
  const leaveEditor = () => {
    setEditor(undefined);
    if (!grid.current?.contains(document.activeElement)) {
      const toggle = editToggle.current;
      const inMenu = toggle?.closest('.desktop[data-dock-action]')?.querySelector<HTMLElement>('.desktop-dock-action');
      (inMenu ?? toggle)?.focus({ preventScroll: true });
    }
    if (wantsEditor) void navigate(pathname, { replace: true });
  };
  useLayoutEffect(() => {
    if (!isGrid && grid.current) forgetPlaces(grid.current);
  }, [isGrid]);
  useLayoutEffect(() => {
    if (!editing) return;
    window.dispatchEvent(new CustomEvent(workspaceEditingEvent, { detail: true }));
    return () => {
      window.dispatchEvent(new CustomEvent(workspaceEditingEvent, { detail: false }));
    };
  }, [editing]);
  useIdlePreload(homeEditor.preload);

  const known = new Set([...installed.map(({ info }) => info.urn), ...pairedApps.keys()]);
  const membership = cluster?.isError ? undefined : cluster?.data;
  const choices = [
    ...installed.map(({ info }) => ({ urn: info.urn, name: info.name })),
    ...pairedLists.flatMap(({ apps, server }) =>
      apps
        .filter(({ entry }) => entry.info.available)
        .map(({ key, logoUrl, entry }) => ({ urn: key, name: entry.info.name, logoUrl, server: server.name })),
    ),
  ];
  const addsApps = editing && !workspace.showAllApps && choices.length > 0;
  const missing = apps.data
    ? workspace.pinnedApps.filter((urn) => !known.has(urn) && (!urn.includes('/') || pairedPinIsGone(urn, membership, pairedLists)))
    : [];
  const widgets: Record<WidgetId, ReactNode> = {
    applications: (
      <section className="workspace-apps" aria-labelledby="workspace-apps-title">
        <div className="workspace-section-heading">
          <HomeApplicationsHeading
            installed={apps.data ? installed.length + sharedApps.length : undefined}
            running={running + sharedApps.filter(({ entry, stale }) => !stale && entry.app.status === 'running').length}
          />
          <div className="workspace-home-app-actions">
            <Link to="/apps">View all</Link>
          </div>
        </div>
        {apps.isLoadingError ? (
          <div part="notice" data-level="error" className="workspace-message" role="alert">
            Applications could not be loaded.{' '}
            <button type="button" onClick={() => apps.refetch()}>
              Retry
            </button>
          </div>
        ) : null}
        {apps.isPending ? (
          <div className="workspace-app-skeleton">
            <span className="visually-hidden">Loading applications</span>
            <span className="orbis-skeleton" />
            <span className="orbis-skeleton" />
            <span className="orbis-skeleton" />
            <span className="orbis-skeleton" />
          </div>
        ) : null}
        {checkingFirstHome ? (
          <div className="workspace-empty" aria-busy="true">
            <span className="visually-hidden">Loading your workspace</span>
          </div>
        ) : null}
        {homeIds.length ? null : apps.data && apps.data.installed.length === 0 && !hasStarted && !usedHome && tasks.isSuccess ? (
          <div className="workspace-get-started">
            <IconDownload size={44} stroke={1.5} aria-hidden="true" />
            <div>
              <h3>Get started</h3>
              <p>Download apps from the store</p>
              <Link to="/app-store" className="workspace-store-link">
                Open Store
              </Link>
            </div>
          </div>
        ) : apps.data && installed.length === 0 && !checkingFirstHome ? (
          <div className="workspace-empty">
            <IconApps size={28} stroke={1.5} aria-hidden="true" />
            <strong>No apps installed</strong>
            <p>Install an app from the Store.</p>
            <Link to="/app-store">Open Store</Link>
          </div>
        ) : null}
        {installed.length > 0 && !homeIds.length && !addsApps ? (
          <div part="notice" className="workspace-message">
            <p>No pinned apps.</p>
            <button type="button" onClick={() => void edit('apps')}>
              Add apps
            </button>
          </div>
        ) : null}
        {homeIds.length > 0 || addsApps ? (
          <section className="workspace-app-region" aria-label="Installed applications">
            <div className="workspace-app-list">
              {homeIds.map((urn) => {
                const paired = pairedApps.get(urn);
                if (paired)
                  return (
                    <div className="workspace-app-entry" key={urn} data-app={urn}>
                      <HomeAppTile app={paired} serverName={paired.server.name} />
                    </div>
                  );
                const entry = installedById.get(urn);
                if (!entry) return null;
                const { app, info, metadata } = entry;
                const [appId, storeId] = info.urn.split(':');
                const launchUrl = primaryAppAddress(
                  appDestinations({ app, info, metadata }, userSettings, window.location.hostname, access),
                  window.location.origin,
                );
                const appUpdate = Number(app.version) < Number(metadata.latestVersion) && app.ignoredVersion !== metadata.latestVersion;
                const tabOnly = Boolean(
                  launchUrl &&
                    (appOpeningMode(preferences.appLaunch, info.urn, launchUrl, window.location.origin, true) === 'tab' ||
                      blockedEmbeds[info.urn]?.url === launchUrl),
                );
                return (
                  <div className="workspace-app-entry" key={info.urn} data-app={info.urn}>
                    <Link
                      draggable={false}
                      to={launchUrl ?? `/apps/${storeId}/${appId}`}
                      target={launchUrl ? '_blank' : undefined}
                      rel={launchUrl ? 'noopener noreferrer' : undefined}
                      className="workspace-app"
                      onClick={(event) => {
                        if (
                          !event.metaKey &&
                          !event.ctrlKey &&
                          !event.shiftKey &&
                          !event.altKey &&
                          event.button === 0 &&
                          launchUrl &&
                          openApp({ ...info, launchUrl })
                        )
                          event.preventDefault();
                      }}
                      aria-label={`${info.name}, ${app.status}${tabOnly ? ', opens in a new tab' : ''}${appUpdate ? ', update available' : ''}${workspace.pinnedApps.includes(info.urn) ? ', pinned' : ''}`}
                    >
                      <AppLogo urn={info.urn} size={54} alt="" />
                      <span className="workspace-app-copy">
                        <span className="workspace-app-title">
                          <strong>
                            {info.name}
                            {tabOnly ? (
                              <>
                                {'\u2060'}
                                <AppTabIndicator />
                              </>
                            ) : null}
                          </strong>
                        </span>
                        {appUpdate ? <small>Update available</small> : null}
                        <DockerHealth summary appUrn={info.urn} telemetry={containers.data} stale={containers.isError} />
                      </span>
                    </Link>
                    <Link className="workspace-app-manage" to={`/apps/${storeId}/${appId}`} aria-label={`Manage ${info.name}`}>
                      <IconSettings size={17} aria-hidden="true" />
                    </Link>
                  </div>
                );
              })}
              {addsApps ? (
                <div className="workspace-app-entry workspace-app-add">
                  <span className="workspace-app">
                    <span className="workspace-app-plus">
                      <IconPlus size={24} stroke={1.8} aria-hidden="true" />
                    </span>
                    <span className="workspace-app-copy">
                      <strong>Add apps</strong>
                    </span>
                  </span>
                </div>
              ) : null}
            </div>
          </section>
        ) : null}
      </section>
    ),
    activity: <HomeSystemStatus />,
    storage: (
      <section className="workspace-operations" aria-labelledby="workspace-operations-title">
        <div className="workspace-section-heading">
          <div>
            <h2 id="workspace-operations-title">Recent operations</h2>
            <p>{activeTasks.length ? `${activeTasks.length} in progress` : 'Application activity'}</p>
          </div>
          <Link to="/tasks">View all</Link>
        </div>
        {tasks.isError ? (
          <p role="alert">Operation history is unavailable.</p>
        ) : tasks.isPending ? (
          <LoadingRows label="Loading operations" />
        ) : tasks.data?.tasks.length ? (
          <ol className="workspace-recent-tasks">
            {tasks.data.tasks.slice(0, 6).map((task) => {
              const app = installed.find(({ info }) => info.urn === task.appUrn)?.info.name ?? task.displayName ?? task.appUrn.split(':')[0];
              const name = task.server ? `${app} on ${task.server.name}` : app;
              const title = `${taskLabels[task.action]} ${name}`;
              const time = new Date(task.updatedAt).toLocaleTimeString();
              return (
                <li key={task.id}>
                  <Link to="/tasks" aria-label={`${title}, ${taskStates[task.status]}, ${time}`}>
                    <span>
                      <strong>
                        {taskLabels[task.action]} <span className="workspace-recent-app-name">{name}</span>
                      </strong>
                      <small>{time}</small>
                    </span>
                    <b data-status={task.status}>
                      <span className="orbis-control-label">{taskStates[task.status]}</span>
                    </b>
                  </Link>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="workspace-operations-empty">No recent operations.</p>
        )}
      </section>
    ),
    attention: (
      <HomeAttention
        apps={attentionApps.map(({ info, app }) => ({ urn: info.urn, id: info.id, name: info.name, stopped: app.status === 'stopped' }))}
        unhealthy={unhealthy}
        loading={apps.isPending}
        unavailable={apps.isError}
        healthUnavailable={containers.isError || containers.data?.available === false}
        healthPending={containers.isPending}
      />
    ),
  };

  if (arrangement && !wantsEditor)
    return (
      <arrangement.View
        modules={homeSections.map(({ id, label, card }) => ({
          id,
          label,
          available: card ? items.includes(card) : home.placed.length > 0,
          headed: true,
          render: () => (
            <div className="workspace">
              {card
                ? widgets[card]
                : home.placed.map((placed) => (
                    <Widget key={homeItem(placed)} id={placed.widget} size={placed.size} only={workspace.grid?.only?.[placed.key]} />
                  ))}
            </div>
          ),
        }))}
      />
    );

  const renderWidget = (id: string) => {
    const placed = isHomeCard(id) ? undefined : placedWidgets.get(id as `w:${string}`);
    const { size } = shape(id);
    return (
      <div
        key={id}
        className={`workspace-widget ${isHomeCard(id) ? `workspace-widget-${id}` : 'workspace-widget-placed'}`}
        data-home-tile={id}
        data-home-size={size}
        data-widget-size={placed?.size}
      >
        <div className="workspace-widget-content">
          <div className="workspace-widget-material" aria-hidden="true" />
          {isHomeCard(id) ? widgets[id] : placed ? <Widget id={placed.widget} size={placed.size} only={workspace.grid?.only?.[placed.key]} /> : null}
        </div>
      </div>
    );
  };
  const mainItems = order.filter((id) => id !== 'activity');

  return (
    <div className="workspace" data-startup-ready={!apps.isPending} data-editing={editor ? true : undefined} data-arranged={settled || undefined}>
      <div className="workspace-heading">
        <HomeGreeting
          headingRef={heading}
          focusable={focusOnMount}
          hint={editing ? (view === 'phone' ? 'Hold a tile to move it. Tap it for more.' : 'Drag a tile to move it. Click it for more.') : undefined}
        />
        <div className="workspace-actions">
          <button type="button" className="workspace-edit-toggle" aria-label="Edit Home" ref={editToggle} inert={editing} onClick={() => void edit()}>
            <IconPencil size={20} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="workspace-grid" id="workspace-grid" ref={grid} data-grid={isGrid || undefined} data-side-status={isGrid ? undefined : beside}>
        {roomy ? (
          <>
            {mainItems.length ? <div className="workspace-main-stack">{mainItems.map(renderWidget)}</div> : null}
            {statusVisible ? renderWidget('activity') : null}
          </>
        ) : (
          order.map(renderWidget)
        )}
        {order.length || editor ? null : (
          <div className="workspace-all-hidden">
            <strong>Home is empty</strong>
            <p>Add the tiles you want to see here.</p>
            <button type="button" onClick={() => void edit('drawer')}>
              Edit Home
            </button>
          </div>
        )}
      </div>
      {editor ? (
        <Suspense>
          <homeEditor.Component
            key={`${editor.view} ${editor.columns}`}
            grid={grid}
            opener={editToggle}
            view={editor.view}
            columns={editor.columns}
            userId={userId}
            active={editor.active}
            start={editor.start}
            saved={editor.saved}
            draft={editor.draft}
            begin={editor.begin}
            cards={widgets}
            placed={home.placed}
            apps={{ choices, missing, ready: apps.data !== undefined, failed: apps.isLoadingError }}
            problem={home.problem ? `Your widgets cannot be changed now. ${home.problem.message}` : undefined}
            onDraft={changeDraft}
            onEnd={endEditing}
            onGone={leaveEditor}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
