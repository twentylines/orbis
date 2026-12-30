import './past-copy.css';
import { dehydrate, hydrate, QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { startTransition, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { pictureApp } from '@/components/app-logo/app-logo';
import { keepFile } from '@/lib/private-files';
import { getInstalledAppsQueryKey, getLinksQueryKey } from '@/api-client/@tanstack/react-query.gen';
import type { MyAppsDto } from '@/api-client/types.gen';
import { readSystemColourMode } from '@/desktop/colour-mode';
import { containerTelemetryKey } from '@/desktop/containers';
import { clockRoom } from '@/desktop/bar-still';
import { createDockCorner } from '@/desktop/dock-corner-motion';
import { createDockMotion } from '@/desktop/dock-motion';
import { dockAtRest } from '@/desktop/dock-stage';
import { PastTime } from '@/desktop/past-time';
import { serverAppsQuery, usePairedServers } from '@/desktop/paired-apps';
import { type DesktopPreferences, isPreferences, normalisePreferences, useDesktopPreferences } from '@/desktop/preferences';
import type { Spring } from '@/desktop/spring';
import { DesktopPreferencesContext } from '@/desktop/preferences-context';
import { WindowVisibilityContext } from '@/desktop/window-visibility';
import Dashboard from '@/modules/dashboard/pages/dashboard';
import { type LoadedPlaces, placesKey } from '@/modules/widgets/widget-data';
import type { ContainerTelemetry } from '@runtipi/common/schemas';
import { liveDesktop, stripCopy, surroundLike } from './desktop-copy';
import type { HomeJob, HomeShots } from './home-shots';
import { appsAround, type Stop, wholeNear } from './lane-model';
import type { LaneSource } from './lane-source';
import { paintPast } from './past-look';

type MomentStop = Extract<Stop, { kind: 'moment' }>;
type Installed = MyAppsDto['installed'][number];
type Tasks = { tasks: { id: string; createdAt: string }[] };

const modeOf = ({ mode }: DesktopPreferences) => (mode === 'system' ? readSystemColourMode() : mode);
const tasksUntil = (client: QueryClient, at: number) => {
  const history = client.getQueryData<Tasks>(['tasks']);
  return history && { ...history, tasks: history.tasks.filter(({ createdAt }) => Date.parse(createdAt) <= at) };
};

/** An app as it is listed now, or what is still known of one that was removed. */
function installedThen(urn: string, now: Installed | undefined, name: string): Installed {
  const app = { ...now?.app, status: 'running', version: 1, ignoredVersion: null };
  const info = { form_fields: [], categories: [], ...now?.info, urn, id: urn.split(':')[0], name, available: true };
  return { ...now, app, info, metadata: { ...now?.metadata, latestVersion: 1 } } as unknown as Installed;
}

const readings = new Set<unknown>(['history', 'history-of', 'system-telemetry', 'host-telemetry', 'host-sensors', 'widget-source']);
/** What Home asks for, answered with what was true then. Readings of the present stay out of it. */
function pastClient(live: QueryClient, { at, apps, widgets }: HomeJob, { appName, server }: LaneSource) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnMount: false, refetchOnWindowFocus: false } } });
  hydrate(
    client,
    dehydrate(live, {
      shouldDehydrateQuery: ({ queryKey, state }) =>
        state.status === 'success' &&
        !readings.has(queryKey[0]) &&
        !(server && ['cluster-server', 'orbis-cluster', 'tasks'].includes(String(queryKey[0]))),
    }),
  );
  const now = new Map(live.getQueryData<MyAppsDto>(getInstalledAppsQueryKey())?.installed.map((entry) => [entry.info.urn, entry]));
  client.setQueryData(getInstalledAppsQueryKey(), { installed: apps.map((urn) => installedThen(urn, now.get(urn), appName(urn))) });
  client.setQueryData(['tasks'], (!server && tasksUntil(live, at)) || { tasks: [] });
  if (server) client.setQueryData(getLinksQueryKey(), { links: [] });
  if (widgets) client.setQueryData(placesKey, { places: { home: widgets }, revisions: {} } as LoadedPlaces);
  const containers = {
    available: true,
    omitted: 0,
    sampledAt: new Date(at).toISOString(),
    containers: apps.map((urn) => ({
      id: urn,
      name: appName(urn),
      appUrn: urn,
      service: null,
      state: 'running',
      health: 'not-configured',
      cpuPercent: null,
      memoryBytes: null,
      memoryLimitBytes: null,
      receivedBytes: null,
      transmittedBytes: null,
      blockReadBytes: null,
      blockWriteBytes: null,
      statsAvailable: false,
    })),
  } satisfies ContainerTelemetry;
  for (const path of ['/api/system/containers', '/api/system/containers?view=health'])
    client.setQueryData([...containerTelemetryKey, path], containers);
  return client;
}

/** The bar, dock and wallpaper around an empty Home. */
function emptyDesktop(live: HTMLElement) {
  const desktop = live.cloneNode(true) as HTMLElement;
  stripCopy(desktop);
  for (const node of desktop.querySelectorAll(
    '.orbis-app-tray > *, .desktop > :not(.desktop-wallpaper-layer, .desktop-system-bar, .desktop-main, .desktop-dock, .theme-bar-place)',
  ))
    node.remove();
  // The page in front may have put its own controls there.
  desktop.querySelector('.desktop-dock-tools')?.replaceChildren();
  const name = desktop.querySelector('.desktop-dock-item[href="/dashboard"]')?.getAttribute('aria-label') ?? 'Workspace';
  const label = document.createElement('b');
  label.textContent = name;
  desktop.querySelector('.desktop-current-label > .bar-line')?.replaceChildren(label);
  desktop.setAttribute('data-page-scroll', '');
  desktop.setAttribute('data-dock-action', '');
  const home = document.createElement('div');
  home.className = 'desktop-view desktop-view-home';
  home.innerHTML = '<div class="desktop-route-content"><div class="desktop-route-children"></div></div>';
  const main = desktop.querySelector<HTMLElement>('.desktop-main');
  main?.replaceChildren(home);
  main?.removeAttribute('style');
  for (const item of desktop.querySelectorAll('.desktop-dock-item')) {
    const active = item.getAttribute('href') === '/dashboard';
    item.classList.toggle('is-active', active);
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  return { desktop, room: home.querySelector('.desktop-route-children') as HTMLElement };
}

/** The dock lays itself out, so it does that once for the place it had on Home. */
function settleDock(desktop: HTMLElement) {
  const dock = desktop.querySelector<HTMLElement>('.desktop-dock');
  if (!dock) return () => undefined;
  for (const name of ['data-back', 'data-tools', 'data-scroll-collapsed', 'data-scroll-top']) dock.removeAttribute(name);
  for (const node of dock.querySelectorAll<HTMLElement>('[style]')) node.removeAttribute('style');
  const { dockMode } = dock.dataset;
  const idle = { onHot: () => undefined, expand: () => undefined, onSections: () => undefined };
  const motion = (dockMode === 'corner' ? createDockCorner : createDockMotion)(dock, idle);
  const selected = [...dock.querySelectorAll('.desktop-dock-item')].findIndex((item) => item.hasAttribute('aria-current'));
  motion.start({ ...dockAtRest, selected, iconOnly: dockMode === 'auto' });
  return () => motion.dispose();
}

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function Past({ job, shots, source, onDone }: { job: HomeJob; shots: HomeShots; source: LaneSource; onDone: () => void }) {
  const live = useQueryClient();
  const present = useDesktopPreferences();
  const host = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<HTMLElement | null>(null);
  const [begun] = useState(() => ({
    client: pastClient(live, job, source),
    present,
    done: onDone,
    wallpaper: source.wallpaper,
    server: source.server,
    appIcon: source.appIcon,
  }));
  const mode = modeOf(job.preferences);
  const value = useMemo(
    () => ({ ...begun.present, preferences: job.preferences, resolvedMode: mode, workspaceCapabilities: undefined }),
    [begun, job, mode],
  );
  useLayoutEffect(() => {
    const now = liveDesktop();
    const element = host.current;
    if (!now || !element) return begun.done();
    const made = emptyDesktop(now);
    made.desktop.dataset.timeFormat = job.preferences.appearance.timeFormat;
    surroundLike(now, element, mode);
    element.replaceChildren(made.desktop);
    let current = true;
    let releaseDock: () => void = () => undefined;
    const draw = async () => {
      await paintPast(
        made.desktop,
        { look: job.preferences, mode },
        {
          look: begun.present.preferences,
          mode: begun.present.resolvedMode,
          colours: begun.present.preferences.appearance.wallpaperColours ? begun.present.displayedWallpaperColours : null,
        },
        (hash) => keepFile(begun.wallpaper(job.desk, hash)),
      );
      if (!current) return;
      startTransition(() => setRoom(made.room));
      releaseDock = settleDock(made.desktop);
      const until = performance.now() + 1500;
      do await frame();
      while (current && performance.now() < until && made.room.querySelector('.widget-loading-value, .workspace-app-skeleton, .workspace') === null);
      while (current && performance.now() < until && made.room.querySelector('.widget-loading-value, .workspace-app-skeleton')) await frame();
      if (!current) return;
      const desktop = made.desktop.cloneNode(true) as HTMLElement;
      stripCopy(desktop);
      for (const reading of desktop.querySelectorAll('.workspace-activity :is(dd, span, strong), .workspace-operations-empty'))
        if (/^(Unavailable|No recent operations\.)$/.test(reading.textContent)) reading.textContent = '—';
      if (begun.server)
        for (const image of desktop.querySelectorAll<HTMLImageElement>('img[src*="/api/marketplace/apps/"]')) {
          const urn = /\/api\/marketplace\/apps\/([^/]+)\/image/.exec(image.src)?.[1];
          if (urn) pictureApp(image, begun.appIcon(decodeURIComponent(urn)));
        }
      const bar = made.desktop.querySelector<HTMLElement>('.desktop-system-bar');
      shots.keep(job, desktop, bar ? clockRoom(bar) : undefined);
      begun.done();
    };
    draw().catch(() => {
      if (!current) return;
      shots.fail();
      begun.done();
    });
    return () => {
      current = false;
      releaseDock();
      element.replaceChildren();
      begun.client.clear();
    };
  }, [job, mode, shots, begun]);
  return (
    <div ref={host} className="ml-home-stage" inert aria-hidden="true">
      {room
        ? createPortal(
            <QueryClientProvider client={begun.client}>
              <DesktopPreferencesContext.Provider value={value}>
                <WindowVisibilityContext.Provider value={false}>
                  <PastTime.Provider value={job.at}>
                    <Suspense>
                      <Dashboard />
                    </Suspense>
                  </PastTime.Provider>
                </WindowVisibilityContext.Provider>
              </DesktopPreferencesContext.Provider>
            </QueryClientProvider>,
            room,
          )
        : null}
    </div>
  );
}

/** Draws the Home of every moment around the one in front, one after the other and out of sight. */
/** How many moments around the one in front are drawn exactly as they were. */
const NEAR = 8;
type StageProps = {
  source: LaneSource;
  stops: readonly Stop[];
  index: number;
  shots: HomeShots;
  travel: Spring;
  /** The lane flies over many moments at once. */
  flying?: () => boolean;
  /** A restore runs, so only its moment is drawn. */
  only?: string;
};
export function HomeStage({ source, stops, index, shots, travel, flying, only }: StageProps) {
  const client = useQueryClient();
  const { preferences } = useDesktopPreferences();
  const [job, setJob] = useState<HomeJob | null>(null);
  const [round, setRound] = useState(0);
  const paired = usePairedServers();
  const latest = useRef({ source, preferences, paired });
  latest.current = { source, preferences, paired };
  // biome-ignore lint/correctness/useExhaustiveDependencies: Every round looks for the next moment.
  useEffect(() => {
    if (job || shots.failed) return;
    const { source: from, preferences: today } = latest.current;
    const moments = from.history?.moments ?? [];
    const wanted = stops
      // One key leads to the oldest moments, so they come right after those in sight. The others follow while the lane rests.
      .map((stop, at) => ({ stop, at, away: at < index ? (index - at) * 2 : at - index }))
      .map(({ stop, at, away }) => ({ stop, near: away <= NEAR, away: away > NEAR && at >= stops.length - 6 ? NEAR + 1 : away }))
      .filter(
        (entry): entry is { stop: MomentStop; near: boolean; away: number } =>
          entry.stop.kind === 'moment' &&
          (!only || entry.stop.moment.id === only) &&
          !(entry.near || only ? shots.exact(entry.stop.moment.id) : shots.find(entry.stop.moment.id)),
      )
      .map((entry) => ({ ...entry, lent: Number(shots.find(entry.stop.moment.id) !== undefined) + (entry.near || only ? 0 : 1) }))
      .sort((a, b) => a.lent - b.lent || a.away - b.away);
    const read = (stop: MomentStop) => {
      const near = wholeNear(stop.moment, moments);
      return near && from.readDesk ? from.readDesk(near.id).catch(() => null) : Promise.resolve(null);
    };
    const [{ stop: next, lent, near } = {}, ...later] = wanted;
    if (!next) return;
    for (const { stop } of later.slice(0, 2)) void read(stop);
    let current = true;
    // Drawing one takes several frames, so all but the first wait until the lane rests.
    const rest = async () => {
      while (
        current &&
        (flying?.() || ((lent || shots.started) && (Math.abs(travel.velocity) > 0.05 || Math.abs(travel.target - travel.value) > 0.01)))
      )
        await frame();
    };
    const known = async () => {
      const [desk] = await Promise.all([read(next), rest()]);
      if (isPreferences(desk?.preferences) && desk.preferences.workspace?.pinnedApps?.some((pin) => pin.includes('/')))
        await Promise.race([
          Promise.allSettled(latest.current.paired.map((server) => client.ensureQueryData(serverAppsQuery(server)))),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
      return desk;
    };
    void known().then((desk) => {
      if (!current) return;
      // The Home of this server says nothing about a paired one.
      if (from.server && !isPreferences(desk?.preferences)) return shots.fail();
      const { id, at } = next.moment;
      const then = isPreferences(desk?.preferences) ? normalisePreferences(desk.preferences) : today;
      const apps = [...new Set([...appsAround(next.moment, moments), ...next.shape.notReached])];
      const widgets = desk?.widgets ?? null;
      const clock = widgets?.widgets.some(({ widget }) => {
        const content = client.getQueryData<{ manifest: { data: readonly string[] } }>(['widgets', 'content', widget]);
        return !content || content.manifest.data.some((name) => name.startsWith('clock.'));
      });
      const { serverName, preset, mode, density, wallpaper, wallpaperMode, wallpaperPreset, workspace, appearance, colours } = then;
      const layout = JSON.stringify([
        [from.server?.id, serverName, preset, mode, density, wallpaper, wallpaperMode, wallpaperPreset, workspace, appearance, colours],
        apps,
        widgets,
      ]);
      const operations =
        from.server || workspace.hidden.includes('storage')
          ? []
          : (tasksUntil(client, at)
              ?.tasks.slice(0, 6)
              .map((task) => task.id) ?? []);
      const key = [layout, ...operations, ...(clock ? [at] : [])].join(' ');
      if (shots.share(id, key) || ((!lent || !near) && shots.lend(id, layout))) setRound((count) => count + 1);
      else setJob({ id, desk: wholeNear(next.moment, moments)?.id ?? id, key, layout, at, apps, preferences: then, widgets });
    });
    return () => {
      current = false;
    };
  }, [job, round, stops, index, shots, client, only]);
  return job ? (
    <ErrorBoundary
      fallback={null}
      onError={() => {
        shots.fail();
        setJob(null);
      }}
    >
      {createPortal(<Past key={job.id} job={job} shots={shots} source={source} onDone={() => setJob(null)} />, document.body)}
    </ErrorBoundary>
  ) : null;
}
