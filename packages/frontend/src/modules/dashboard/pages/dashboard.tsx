import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { AppLogo } from '@/components/app-logo/app-logo';
import { defaultDesktopPreferences, useDesktopPreferences, type WidgetId, type WorkspacePreferences } from '@/desktop/preferences';
import { containerHealthView } from '@/desktop/container-health';
import { useContainerTelemetry } from '@/desktop/containers';
import { DockerHealth } from '@/components/docker-health/docker-health';
import { useAppLauncher } from '@/desktop/app-launcher';
import { appDestinations } from '@/desktop/app-destinations';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { appOpeningMode, primaryAppAddress } from '@/desktop/app-opening';
import { useBlockedAppEmbeds } from '@/desktop/app-embedding';
import { useDesktopWindows } from '@/desktop/window-viewport';
import { AppTabIndicator } from '@/desktop/app-tab-indicator';
import { useAppContext } from '@/context/app-context';
import { usePageArrangement } from '@/desktop/page-modules';
import { homeSections } from './home-sections';
import { useTasks, taskIsActive, taskLabels, taskStates } from '@/desktop/tasks';
import { IconApps, IconGripVertical, IconTrash, IconSettings, IconDownload, IconPencil, IconCheck } from '@tabler/icons-react';
import { maximumPlacements } from '@runtipi/common/schemas/widgets';
import { useQuery } from '@tanstack/react-query';
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router';
import './dashboard.css';
import { useCluster } from '@/desktop/cluster';
import { ClusterHome } from '@/desktop/cluster-views';
import { HomeAppTile } from '@/desktop/home-app-tile';
import { useClusterApps, usePairedServers } from '@/desktop/paired-apps';

import { homeApps } from '@/desktop/workspace-apps';
import { useWorkspaceSortable } from '@/desktop/workspace-sortable';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { sectionMotionEasing } from '@/desktop/section-motion-geometry';
import { defaultWorkspaceLayout, mergeWorkspaceOrder, toolbarActionIds, workspaceEditingEvent } from '@/desktop/workspace-layout';
import './dashboard-editing.css';
import { DashboardEditing, ApplicationEditing } from './dashboard-editing';

import { HomeSystemStatus } from '../components/home-system-status';
import { HomeAttention } from '../components/home-attention';
import { HomeGreeting } from './home-greeting';
import './home-heading.css';
import { HomeApplicationsHeading } from './home-applications-heading';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import { type HomeItem, homeCards, homeItem, homeOrder, isHomeCard, newPlacement } from '@/modules/widgets/home-cards';
import { useWidgetPlace } from '@/modules/widgets/widget-data';
import { Widget } from '@/modules/widgets/widget-view';

const widgetLibrary = createLazy(
  () => import('@/modules/widgets/widget-library'),
  ({ WidgetLibrary }) => WidgetLibrary,
);

export default function Dashboard({ focusOnMount = false }: { focusOnMount?: boolean }) {
  const cluster = useCluster();
  if (cluster.merged || (cluster.selectedServer && !cluster.selectedServer.local)) return <ClusterHome />;
  return <LocalDashboard focusOnMount={focusOnMount} />;
}

function LocalDashboard({ focusOnMount = false }: { focusOnMount?: boolean }) {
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
  const workspaceElement = useRef<HTMLDivElement>(null);
  const editToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusOnMount) heading.current?.focus({ preventScroll: true });
  }, [focusOnMount]);
  const [editing, setEditing] = useState(false);
  const editorLayout = useRef(new Map<HTMLElement, { left: number; top: number }>());
  const editorAnimations = useRef<Animation[]>([]);
  const captureEditorLayout = useCallback(() => {
    editorLayout.current.clear();
    if (!prefersReducedMotion()) {
      for (const element of document.querySelectorAll<HTMLElement>(
        '.workspace-heading-copy, .workspace-grid, .workspace-edit-toggle, .desktop-system-bar .desktop-brand, .desktop-system-actions',
      )) {
        const { left, top } = element.getBoundingClientRect();
        editorLayout.current.set(element, { left, top });
      }
    }
    for (const animation of editorAnimations.current) animation.cancel();
    editorAnimations.current = [];
  }, []);
  const changeEditing = useCallback(
    (next: boolean) => {
      captureEditorLayout();
      setEditing(next);
    },
    [captureEditorLayout],
  );
  useLayoutEffect(() => {
    const before = new Map(editorLayout.current);
    editorLayout.current.clear();
    if (!prefersReducedMotion() && heading.current?.closest('.workspace')?.hasAttribute('data-editing') === editing) {
      for (const [element, old] of before) {
        if (!element.isConnected) continue;
        const next = element.getBoundingClientRect();
        const x = old.left - next.left;
        const y = old.top - next.top;
        if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) continue;
        const animation = element.animate([{ transform: `translate3d(${x}px, ${y}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }], {
          duration: 320,
          easing: sectionMotionEasing,
          fill: 'both',
        });
        animation.id = 'orbis-home-editor-settle';
        editorAnimations.current.push(animation);
        void animation.finished.then(
          () => animation.cancel(),
          () => undefined,
        );
      }
    }
    return () => {
      for (const animation of editorAnimations.current) animation.cancel();
      editorAnimations.current = [];
    };
  }, [editing]);
  const hasEdited = useRef(false);
  const [appSearch, setAppSearch] = useState('');
  const [appChooserOpen, setAppChooserOpen] = useState(false);
  const roomy = useDesktopWindows();
  const [saveRequested, setSaveRequested] = useState(false);
  const { preferences, update, syncState } = useDesktopPreferences();
  const { workspace } = preferences;
  const home = useWidgetPlace('home');
  const placedWidgets = new Map(home.placed.map((placed) => [homeItem(placed), placed]));
  const [addingWidget, setAddingWidget] = useState(false);
  const [addedWidget, setAddedWidget] = useState<HomeItem>();
  const libraryOpened = useOpenedOnce(addingWidget);
  const addedIsPlaced = addedWidget !== undefined && placedWidgets.has(addedWidget);
  useEffect(() => {
    if (!addedIsPlaced) return;
    workspaceElement.current?.querySelector(`[data-sortable-id="${addedWidget}"]`)?.scrollIntoView({ block: 'center' });
    setAddedWidget(undefined);
  }, [addedIsPlaced, addedWidget]);
  const statusVisible = !workspace.hidden.includes('activity');
  const apps = useQuery({ ...getInstalledAppsOptions(), staleTime: 15000, refetchInterval: 15000 });
  const containers = useContainerTelemetry(statusVisible ? 'metrics' : 'health', true, containerHealthView);
  const tasks = useTasks();

  const pairedPins = workspace.pinnedApps.some((pin) => pin.includes('/'));
  const pairedLists = useClusterApps(usePairedServers(), { needed: pairedPins || editing });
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

  const saveWorkspace = (next: WorkspacePreferences) => update({ workspace: next });
  const unpinApp = (urn: string) => {
    const position = appSort.order.indexOf(urn);
    saveWorkspace({ ...workspace, pinnedApps: workspace.pinnedApps.filter((pin) => pin !== urn) });
    requestAnimationFrame(() => {
      const entries = Array.from(workspaceElement.current?.querySelectorAll<HTMLElement>('.workspace-app-entry[data-sortable-id]') ?? []);
      const surviving = entries.find((entry) => entry.dataset.sortableId === urn) ?? entries[Math.min(position, entries.length - 1)];
      (
        surviving?.querySelector<HTMLButtonElement>('.workspace-app-grip') ??
        workspaceElement.current?.querySelector<HTMLElement>('.workspace-app-chooser summary')
      )?.focus({ preventScroll: true });
    });
  };
  const hideWidget = (id: HomeItem) => {
    const position = orderedWidgets.indexOf(id);
    const next = orderedWidgets[position + 1] ?? orderedWidgets[position - 1] ?? orderedWidgets[0];
    if (isHomeCard(id)) saveWorkspace({ ...workspace, hidden: [...workspace.hidden, id] });
    else if (home.ready) home.save.mutate({ ...home.content, widgets: home.content.widgets.filter((placed) => homeItem(placed) !== id) });
    requestAnimationFrame(() => {
      const target = next
        ? workspaceElement.current?.querySelector<HTMLButtonElement>(`.workspace-widget[data-sortable-id="${next}"] .workspace-drag-grip`)
        : null;
      (target ?? workspaceElement.current?.querySelector<HTMLElement>('.workspace-widget-chooser summary') ?? editToggle.current)?.focus({
        preventScroll: true,
      });
    });
  };

  const movableCards = workspace.order.filter((id) => !workspace.hidden.includes(id) && (!roomy || id !== 'activity'));
  const movableWidgets = homeOrder(movableCards, home.content.widgets, home.content.order);
  const widgetSort = useWorkspaceSortable(
    movableWidgets,
    (order, moved) => {
      if (!movableWidgets.includes(moved)) return;
      saveWorkspace({ ...workspace, order: mergeWorkspaceOrder(workspace.order, movableCards, order.filter(isHomeCard)) });
      if (home.ready && home.content.widgets.length) home.save.mutate({ ...home.content, order });
    },
    editing,
    'swap',
  );
  const orderedWidgets = mergeWorkspaceOrder(movableWidgets, movableWidgets, widgetSort.order);
  const mainWidgets = orderedWidgets.filter((id) => id !== 'activity');
  const pinned = new Set(workspace.pinnedApps);
  // Apps of paired servers appear on this Home only when they are pinned.
  const homeIds = homeApps(
    [...installed.map(({ info }) => info.urn), ...[...pairedApps.keys()].filter((key) => pinned.has(key))].map((urn) => ({ info: { urn } })),
    workspace.pinnedApps,
    workspace.showAllApps,
  ).map(({ info }) => info.urn);
  const visiblePinnedIds = homeIds.filter((urn) => pinned.has(urn));
  const unpinnedIds = homeIds.filter((urn) => !pinned.has(urn));
  const installedById = new Map(installed.map((entry) => [entry.info.urn, entry]));
  const appSort = useWorkspaceSortable(
    visiblePinnedIds,
    (ordered) => saveWorkspace({ ...workspace, pinnedApps: [...ordered, ...workspace.pinnedApps.filter((urn) => !ordered.includes(urn))] }),
    editing,
  );
  const layout = workspace.layout ?? defaultWorkspaceLayout;
  useLayoutEffect(() => {
    if (!editing) return;
    window.dispatchEvent(new CustomEvent(workspaceEditingEvent, { detail: true }));
    return () => {
      window.dispatchEvent(new CustomEvent(workspaceEditingEvent, { detail: false }));
    };
  }, [editing]);
  useEffect(() => {
    if (!saveRequested || home.save.isPending) return;
    if (home.save.isError) setSaveRequested(false);
    else if (syncState === 'saved' || syncState === 'local') {
      changeEditing(false);
      setSaveRequested(false);
      editToggle.current?.focus({ preventScroll: true });
    } else if (syncState === 'error') setSaveRequested(false);
  }, [saveRequested, syncState, changeEditing, home.save.isPending, home.save.isError]);

  const finishEditing = () => {
    if (saveRequested) return;
    if (!editing) {
      hasEdited.current = true;
      setAppSearch('');
      setAppChooserOpen(false);
      editToggle.current?.focus({ preventScroll: true });
      return changeEditing(true);
    }
    setSaveRequested(true);
    if (syncState === 'error') saveWorkspace({ ...workspace });
    if (home.ready && home.save.isError) home.save.mutate(home.content);
  };
  const widgets: Record<WidgetId, ReactNode> = {
    applications: (
      <section className="workspace-apps" aria-labelledby="workspace-apps-title">
        <div className="workspace-section-heading">
          <HomeApplicationsHeading installed={apps.data ? installed.length : undefined} running={running} />
          {editing ? null : (
            <div className="workspace-home-app-actions">
              <Link to="/apps">View all</Link>
            </div>
          )}
        </div>
        <div className="workspace-edit-reveal workspace-app-editor-reveal" inert={!editing} aria-hidden={!editing}>
          <div className="workspace-edit-clip">
            {hasEdited.current ? (
              <ApplicationEditing
                workspace={workspace}
                apps={installed}
                paired={pairedLists}
                appsReady={apps.data !== undefined}
                appsFailed={apps.isLoadingError}
                search={appSearch}
                setSearch={setAppSearch}
                chooserOpen={appChooserOpen}
                setChooserOpen={setAppChooserOpen}
                save={saveWorkspace}
              />
            ) : null}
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
        {installed.length > 0 && !homeIds.length ? (
          <div part="notice" className="workspace-message">
            <p>No pinned apps.</p>
            {editing ? null : (
              <button
                type="button"
                onClick={() => {
                  finishEditing();
                  setAppChooserOpen(true);
                  requestAnimationFrame(() => workspaceElement.current?.querySelector<HTMLElement>('.workspace-app-chooser summary')?.focus());
                }}
              >
                Add apps
              </button>
            )}
          </div>
        ) : null}
        {homeIds.length > 0 ? (
          <section className="workspace-app-region" aria-label="Installed applications">
            <div className="workspace-app-list">
              {[...appSort.order, ...unpinnedIds].map((urn) => {
                const editBar = (name: string) =>
                  pinned.has(urn) ? (
                    <div className="workspace-edit-reveal workspace-app-edit-reveal" inert={!editing} aria-hidden={!editing}>
                      <div className="workspace-edit-clip">
                        <div className="workspace-app-editbar">
                          <button className="workspace-drag-grip workspace-app-grip" type="button" {...appSort.gripProps(urn, name)}>
                            <IconGripVertical size={18} aria-hidden="true" />
                          </button>
                          <button type="button" className="workspace-app-unpin" aria-label={`Unpin ${name}`} onClick={() => unpinApp(urn)}>
                            <IconTrash size={18} aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : null;
                const paired = pairedApps.get(urn);
                if (paired)
                  return (
                    <div className="workspace-app-entry" key={urn} {...appSort.itemProps(urn)}>
                      {editBar(`${paired.entry.info.name} on ${paired.server.name}`)}
                      <HomeAppTile app={paired} serverName={paired.server.name} editing={editing} />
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
                  <div className="workspace-app-entry" key={info.urn} {...(pinned.has(urn) ? appSort.itemProps(urn) : {})}>
                    {editBar(info.name)}
                    <Link
                      draggable={false}
                      tabIndex={editing ? -1 : undefined}
                      to={launchUrl ?? `/apps/${storeId}/${appId}`}
                      target={launchUrl ? '_blank' : undefined}
                      rel={launchUrl ? 'noopener noreferrer' : undefined}
                      className="workspace-app"
                      onClick={(event) => {
                        if (editing) {
                          event.preventDefault();
                          return;
                        }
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
                    {editing ? null : (
                      <Link className="workspace-app-manage" to={`/apps/${storeId}/${appId}`} aria-label={`Manage ${info.name}`}>
                        <IconSettings size={17} aria-hidden="true" />
                      </Link>
                    )}
                  </div>
                );
              })}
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

  if (arrangement)
    return (
      <arrangement.View
        modules={homeSections.map(({ id, label, card }) => ({
          id,
          label,
          available: card ? !workspace.hidden.includes(card) : home.placed.length > 0,
          headed: true,
          render: () => (
            <div className="workspace">
              {card ? widgets[card] : home.placed.map((placed) => <Widget key={homeItem(placed)} id={placed.widget} size={placed.size} />)}
            </div>
          ),
        }))}
      />
    );

  const resetLayout = () => {
    hasEdited.current = true;
    changeEditing(false);
    setSaveRequested(false);
    editToggle.current?.focus({ preventScroll: true });
    update({
      toolbarOrder: [...toolbarActionIds],
      workspace: {
        ...workspace,
        order: [...defaultDesktopPreferences.workspace.order],
        hidden: [],
        wide: [...defaultDesktopPreferences.workspace.wide],
        layout: layout.widgets.applications ? { ...defaultWorkspaceLayout, widgets: { applications: layout.widgets.applications } } : undefined,
      },
    });
    if (home.ready && home.content.order) home.save.mutate({ widgets: home.content.widgets });
  };
  const frameOf = (id: HomeItem) => {
    if (isHomeCard(id))
      return {
        label: homeCards[id].label,
        remove: `Hide ${homeCards[id].label}`,
        body: widgets[id],
        props: {
          className: `workspace-widget workspace-widget-${id}`,
          style: {
            ...(id !== 'applications' && layout.widgets[id] ? { '--workspace-widget-height': `${layout.widgets[id]?.height}px` } : {}),
          } as CSSProperties,
          'data-workspace-slot': workspace.order.indexOf(id),
        },
      };
    const placed = placedWidgets.get(id);
    const label = placed?.name ?? 'widget';
    return {
      label,
      remove: `Remove ${label}`,
      body: placed ? <Widget id={placed.widget} size={placed.size} /> : null,
      props: { className: 'workspace-widget workspace-widget-placed', 'data-widget-size': placed?.size },
    };
  };
  const renderWidget = (id: HomeItem) => {
    const { label, remove, body, props } = frameOf(id);
    return (
      <div key={id} {...props} {...(movableWidgets.includes(id) ? widgetSort.itemProps(id) : {})}>
        <div className="workspace-widget-editbar" inert={!editing} aria-hidden={!editing}>
          {movableWidgets.includes(id) ? (
            <button className="workspace-drag-grip" type="button" {...widgetSort.gripProps(id, label)}>
              <IconGripVertical size={18} aria-hidden="true" />
            </button>
          ) : null}
          <button
            className="workspace-widget-hide"
            type="button"
            aria-label={remove}
            disabled={!isHomeCard(id) && !home.ready}
            onClick={() => hideWidget(id)}
          >
            <IconTrash size={17} aria-hidden="true" />
          </button>
        </div>
        <div className="workspace-widget-content">
          <div className="workspace-widget-material" aria-hidden="true" />
          {body}
        </div>
      </div>
    );
  };

  return (
    <div
      className="workspace"
      ref={workspaceElement}
      data-startup-ready={!apps.isPending}
      data-editing={editing || undefined}
      data-arranged={hasEdited.current || undefined}
    >
      <div className="workspace-heading">
        <HomeGreeting headingRef={heading} focusable={focusOnMount} />
        <div className="workspace-actions">
          {editing ? (
            <DashboardEditing workspace={workspace} save={saveWorkspace} reset={resetLayout} addWidget={() => setAddingWidget(true)} />
          ) : null}
          <div className="workspace-edit-controls">
            <button
              type="button"
              className="workspace-edit-toggle"
              aria-label={editing ? (saveRequested ? 'Saving workspace' : 'Save workspace') : 'Edit workspace'}
              aria-pressed={editing}
              ref={editToggle}
              aria-expanded={editing}
              aria-controls={editing ? 'workspace-editor workspace-grid' : 'workspace-grid'}
              onClick={finishEditing}
              aria-disabled={saveRequested}
              aria-busy={saveRequested}
            >
              {editing ? <IconCheck size={20} aria-hidden="true" /> : <IconPencil size={20} aria-hidden="true" />}
            </button>
          </div>
        </div>
      </div>

      {editing && syncState === 'error' ? (
        <p className="workspace-editor-sync" role="alert">
          Could not save this layout. Select Save workspace to retry.
        </p>
      ) : null}

      {home.save.error ? (
        <p className="workspace-editor-sync" role="alert">
          Your widgets could not be saved. {home.save.error.message}
        </p>
      ) : editing && home.problem ? (
        <p className="workspace-editor-sync" role="alert">
          Your widgets cannot be changed now. {home.problem.message}
        </p>
      ) : null}
      {libraryOpened ? (
        <Suspense>
          <widgetLibrary.Component
            open={addingWidget}
            place="home"
            canAdd={home.ready && home.content.widgets.length < maximumPlacements}
            onAdd={(widget, size) => {
              const added = newPlacement(widget, size);
              home.save.mutate({ ...home.content, widgets: [...home.content.widgets, added] });
              setAddingWidget(false);
              setAddedWidget(homeItem(added));
            }}
            onClose={() => setAddingWidget(false)}
          />
        </Suspense>
      ) : null}

      <span className="visually-hidden" id="workspace-move-help">
        Press Space to pick up, arrows to move, Enter to drop, or Escape to cancel.
      </span>
      <output className="visually-hidden" aria-live="polite" aria-atomic="true">
        {widgetSort.announcement}
      </output>
      <output className="visually-hidden" aria-live="polite" aria-atomic="true">
        {appSort.announcement}
      </output>

      <div
        className="workspace-grid"
        id="workspace-grid"
        data-widgets={(!roomy && home.placed.length > 0) || undefined}
        data-side-status={roomy && statusVisible && mainWidgets.length > 0}
      >
        {roomy ? (
          <>
            {mainWidgets.length ? (
              <div className="workspace-main-stack" data-widgets={home.placed.length > 0 || undefined}>
                {mainWidgets.map(renderWidget)}
              </div>
            ) : null}
            {statusVisible ? renderWidget('activity') : null}
          </>
        ) : (
          orderedWidgets.map(renderWidget)
        )}
        {workspace.hidden.length === workspace.order.length && !home.content.widgets.length ? (
          <div className="workspace-all-hidden">
            <strong>All widgets are hidden</strong>
            <p>Show widgets in Edit workspace.</p>
            {editing ? null : (
              <button type="button" onClick={finishEditing}>
                Edit workspace
              </button>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
