import type { TemplateScope } from '@runtipi/common/schemas/template-view';
import { lists as knownLists, type ListName } from '@runtipi/common/schemas/theme/registry';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { sourceInfo, sourcesFor, type WidgetRow, type WidgetSourceName, type WidgetValue } from '@runtipi/common/schemas/widgets';
import { replaceEqualDeep, useQueries, useQuery } from '@tanstack/react-query';
import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { getInstalledAppsOptions, getLinksOptions } from '@/api-client/@tanstack/react-query.gen';
import { useAppContext } from '@/context/app-context';
import { useOpenedApps } from '@/desktop/app-launcher';
import type { OpenedApps } from '@/desktop/app-library';
import { installedOrbisBuildOptions } from '@/desktop/orbis-release';
import { orbisRelease } from '@/desktop/orbis-version';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useThemeSoundPreferences } from '@/modules/interface-theme/theme-sound-preferences';
import { workingApps, workOf } from '@/desktop/app-task';
import { useTasks } from '@/desktop/tasks';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useClusterApps, usePairedServers, type ClusterApp } from '@/desktop/paired-apps';
import { hasAppUpdate, type InstalledApp } from '@/modules/widgets/template-actions';
import { combineReadings, sourceOptions, useMinute } from '@/modules/widgets/widget-data';
import { usePlaceRows } from '../workspace/page-names';
import { powerWords } from './power-words';
import { binRows } from '../shell/icon-actions';
import { namesIn, themeTypes } from './template-names';

/** What Orbis knows here and now, for example the open windows or the title of this one. */
export type Given = {
  values?: Record<string, WidgetValue | undefined>;
  lists?: Partial<Record<ListName, WidgetRow[]>>;
  /** Names somebody else reads. */
  elsewhere?: ReadonlySet<string>;
};
const workFields = ['busy', 'step', 'percent'];
/** Only a template that shows work reads what is being done. */
export const listsWork = (names: ReadonlySet<string>): boolean => workFields.some((name) => names.has(name));
const nothing: ReadonlySet<string> = new Set();

const known = (values: Record<string, WidgetValue | undefined> = {}) =>
  Object.fromEntries(Object.entries(values).filter((entry): entry is [string, WidgetValue] => entry[1] !== undefined));

const newFor = 3 * 86_400_000;
type Translate = (key: string, options: { defaultValue: string }) => string;
export const categoryName = (category: string, t: Translate) =>
  t(`APP_CATEGORY_${category.toUpperCase()}`, { defaultValue: category.replaceAll('-', ' ') });
const stateWords = (status: string) => {
  const words = status.replaceAll('_', ' ');
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};
/** What a list and a menu know about one app. */
export function appRow(
  found: InstalledApp,
  { t, opened, pinned, task }: { t: Translate; opened: OpenedApps; pinned: readonly string[]; task?: TaskRecord | undefined },
): WidgetRow {
  const { info, app } = found;
  const [category] = info.categories;
  return {
    id: `app:${info.urn}`,
    title: info.name,
    icon: info.urn,
    status: app.status,
    state: stateWords(app.status),
    running: app.status === 'running',
    update: hasAppUpdate(found),
    pinned: pinned.includes(info.urn),
    new: !opened[info.urn] && Date.now() - app.createdAt * 1000 < newFor,
    ...workOf(task),
    ...(info.short_desc && { detail: info.short_desc }),
    ...(info.version && { version: info.version }),
    ...(category && { category: categoryName(category, t), categoryId: category }),
  };
}
/** An app of a paired server in the same lists, named like a share of a network. */
export function pairedRow(
  { key, server, entry, logoUrl, stale, away, updateAvailable }: ClusterApp,
  { t, opened, pinned, tasks = [] }: { t: Translate; opened: OpenedApps; pinned: readonly string[]; tasks?: readonly TaskRecord[] | undefined },
): WidgetRow {
  const { info, app } = entry;
  const [category] = info.categories ?? [];
  return {
    id: `app:${key}`,
    title: `${info.name} on ${server.name}`,
    icon: logoUrl,
    status: stale ? 'stopped' : app.status,
    state: stale ? `${server.name} is ${away ?? 'offline'}` : stateWords(app.status),
    running: !stale && app.status === 'running',
    update: !stale && updateAvailable,
    pinned: pinned.includes(key),
    new: !opened[key] && Date.now() - app.createdAt * 1000 < newFor,
    version: info.version || String(app.version),
    ...workOf(tasks.find((task) => task.appUrn === key && !task.finishedAt)),
    ...(info.short_desc && { detail: info.short_desc }),
    ...(category && { category: categoryName(category, t), categoryId: category }),
  };
}
const nowhere: ReturnType<typeof usePairedServers> = [];
/** The apps of the paired servers as rows, as far as they may be seen here. */
export function usePairedRows(needed: boolean, opened: OpenedApps, pinned: readonly string[], tasks?: readonly TaskRecord[]): WidgetRow[] {
  const { t } = useTranslation();
  const servers = usePairedServers();
  const rows = useClusterApps(needed ? servers : nowhere, { needed, health: false }).flatMap(({ apps }) =>
    apps.filter(({ entry }) => entry.info.available).map((app) => pairedRow(app, { t, opened, pinned, tasks })),
  );
  const last = useRef(rows);
  last.current = replaceEqualDeep(last.current, rows);
  return last.current;
}
const binNames = ['bin', 'bin.full', 'bin.count'];
const appLists = [...binNames, 'apps', 'pinned', 'frequent', 'categories', 'slot programs', 'running', 'containers', 'catalogue'];

/** The values and lists of a signed-in template, kept current while somebody looks. */
export function useThemeScope(nodes: readonly TemplateNode[], given: Given = {}): TemplateScope {
  const visible = useWindowVisible();
  const { user, assistantReady } = useAppContext();
  const { preferences } = useDesktopPreferences();
  const names = useMemo(() => namesIn(nodes), [nodes]);
  const { elsewhere = nothing } = given;
  const sources = useMemo(
    () =>
      sourcesFor([...names].filter((name) => name !== 'apps' && name !== 'server.name' && !elsewhere.has(name))).filter(
        (name): name is Exclude<WidgetSourceName, 'viewer'> => name !== 'viewer',
      ),
    [names, elsewhere],
  );
  const readings = useQueries({
    queries: sources.map((name) =>
      sourceOptions([name], `/api/widgets/sources/${name}`, sourceInfo(name).every, visible && (user.operator || !sourceInfo(name).operator)),
    ),
    combine: combineReadings,
  });
  const places = usePlaceRows();
  const { t } = useTranslation();
  const opened = useOpenedApps();
  const sounds = useThemeSoundPreferences(user.id).enabled;
  const build = useQuery({ ...installedOrbisBuildOptions(), enabled: visible && names.has('server.version'), staleTime: Number.POSITIVE_INFINITY })
    .data?.version;
  const wantsBin = binNames.some((name) => names.has(name));
  const wantsApps = appLists.some((name) => names.has(name));
  const installed = useQuery({ ...getInstalledAppsOptions(), enabled: wantsApps, staleTime: 15_000 }).data?.installed;
  const now = useMinute(visible && (names.has('clock.time') || names.has('clock.date')));
  const { pinnedApps, desktopIcons } = preferences.workspace;
  const tasks = useTasks(wantsApps && listsWork(names)).data?.tasks;
  const working = useMemo(() => workingApps(tasks), [tasks]);
  const own = useMemo(
    () =>
      (wantsApps ? (installed ?? []) : [])
        .filter(({ info }) => info.available)
        .map((found) => appRow(found, { t, opened, pinned: pinnedApps, task: working.get(found.info.urn) })),
    [installed, wantsApps, t, opened, pinnedApps, working],
  );
  const paired = usePairedRows(wantsApps, opened, pinnedApps, tasks);
  const apps = useMemo(() => [...own, ...paired], [own, paired]);
  const links = useQuery({ ...getLinksOptions(), enabled: names.has('links') || wantsBin, staleTime: 60_000 }).data?.links;
  const bin = wantsBin ? binRows(desktopIcons, installed, links) : [];
  const openedAt = (id: WidgetRow[string] | undefined) => opened[String(id).slice('app:'.length)] ?? 0;
  const counts = new Map<string, WidgetRow>();
  for (const { category, categoryId } of apps)
    if (typeof categoryId === 'string') {
      const before = counts.get(categoryId)?.count;
      counts.set(categoryId, {
        id: `category:${categoryId}`,
        title: String(category),
        icon: `store.${categoryId}`,
        count: (typeof before === 'number' ? before : 0) + 1,
      });
    }
  return {
    types: themeTypes,
    values: {
      ...readings.values,
      'clock.time': now,
      'clock.date': now,
      'user.name': user.username,
      'server.name': preferences.serverName,
      'server.address': window.location.host,
      ...(build && { 'server.version': orbisRelease(build).replace('Orbis ', '') }),
      'sounds.on': sounds,
      ...(wantsBin && { 'bin.full': bin.length > 0, 'bin.count': bin.length }),
      ...powerWords(user.operator ? (preferences.powerControl ?? 'orbis') : null),
      'assistant.ready': assistantReady === true && user.operator === true,
      ...known(given.values),
    },
    lists: {
      ...readings.lists,
      pages: places.filter(({ detail }) => !detail),
      apps,
      frequent: apps
        .filter(({ id }) => openedAt(id))
        .sort((left, right) => openedAt(right.id) - openedAt(left.id))
        .slice(0, knownLists.frequent.limit),
      categories: [...counts.values()].sort((left, right) => String(left.title).localeCompare(String(right.title))),
      links: (links ?? []).map(({ id, title, description, iconUrl }) => ({
        id: `link:${id}`,
        title,
        icon: `link:${iconUrl ?? ''}`,
        ...(description && { detail: description }),
      })),
      pinned: pinnedApps.flatMap((urn) => apps.filter(({ id }) => id === `app:${urn}`)),
      bin,
      ...given.lists,
    },
  };
}
