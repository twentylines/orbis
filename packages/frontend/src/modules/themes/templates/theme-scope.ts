import type { TemplateScope } from '@runtipi/common/schemas/template-view';
import { data as knownData, lists as knownLists, type ListName } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode, Text } from '@runtipi/common/schemas/theme/template';
import { sourceInfo, sourcesFor, type WidgetRow, type WidgetSourceName, type WidgetValue } from '@runtipi/common/schemas/widgets';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { useAppContext } from '@/context/app-context';
import { desktopNavigation } from '@/desktop/navigation';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { combineReadings, sourceOptions, useMinute } from '@/modules/widgets/widget-data';
import { pageIds, pagePath } from '../workspace/page-registry';

export const themeTypes: TemplateScope['types'] = {
  values: Object.fromEntries(Object.entries(knownData).map(([name, { type }]) => [name, type])),
  lists: Object.fromEntries(Object.entries(knownLists).map(([name, { fields }]) => [name, fields])),
};

/** Every value and list a template names, so that nothing else is read. */
export function namesIn(nodes: readonly TemplateNode[]): Set<string> {
  const names = new Set<string>();
  const text = (pieces?: Text) => {
    for (const piece of pieces ?? []) if (typeof piece !== 'string') names.add(piece.value);
  };
  const walk = (list: readonly TemplateNode[]) => {
    for (const node of list) {
      if (node.type === 'text') text(node.text);
      if (node.type === 'element') {
        text(node.alt);
        const field = /^\{(.+)\}$/.exec(node.src ?? '')?.[1];
        if (field) names.add(field);
      }
      if (node.type === 'part') {
        text(node.target);
        if (node.value) names.add(node.value);
      }
      if (node.type === 'repeat') names.add(node.items);
      if (node.type === 'if') names.add(node.data);
      if ('children' in node) walk(node.children);
    }
  };
  walk(nodes);
  return names;
}

/** What Orbis knows here and now, for example the open windows or the title of this one. */
export type Given = { values?: Record<string, WidgetValue | undefined>; lists?: Partial<Record<ListName, WidgetRow[]>> };

const known = (values: Record<string, WidgetValue | undefined> = {}) =>
  Object.fromEntries(Object.entries(values).filter((entry): entry is [string, WidgetValue] => entry[1] !== undefined));

const pageRows = (): WidgetRow[] =>
  pageIds.flatMap((page) => {
    const details = desktopNavigation.find(({ path }) => path === pagePath(page));
    return details ? [{ id: `page:${page}`, title: details.label, icon: `page.${page}` }] : [];
  });

/** The values and lists of a signed-in template, kept current while somebody looks. */
export function useThemeScope(nodes: readonly TemplateNode[], given: Given = {}): TemplateScope {
  const visible = useWindowVisible();
  const { user, version } = useAppContext();
  const { preferences } = useDesktopPreferences();
  const names = useMemo(() => namesIn(nodes), [nodes]);
  const sources = useMemo(
    () =>
      sourcesFor([...names].filter((name) => name !== 'apps' && name !== 'server.name')).filter(
        (name): name is Exclude<WidgetSourceName, 'viewer'> => name !== 'viewer',
      ),
    [names],
  );
  const readings = useQueries({
    queries: sources.map((name) =>
      sourceOptions([name], `/api/widgets/sources/${name}`, sourceInfo(name).every, visible && (user.operator || !sourceInfo(name).operator)),
    ),
    combine: combineReadings,
  });
  const wantsApps = names.has('apps') || names.has('pinned');
  const installed = useQuery({ ...getInstalledAppsOptions(), enabled: wantsApps, staleTime: 15_000 }).data?.installed;
  const now = useMinute(visible && (names.has('clock.time') || names.has('clock.date')));
  const { pinnedApps } = preferences.workspace;
  const apps = useMemo(
    () =>
      (wantsApps ? (installed ?? []) : [])
        .filter(({ info }) => info.available)
        .map(
          ({ info, app }): WidgetRow => ({
            id: `app:${info.urn}`,
            title: info.name,
            icon: info.urn,
            status: app.status,
            ...(info.short_desc && { detail: info.short_desc }),
          }),
        ),
    [installed, wantsApps],
  );
  return {
    types: themeTypes,
    values: {
      ...readings.values,
      'clock.time': now,
      'clock.date': now,
      'user.name': user.username,
      'server.name': preferences.serverName,
      'server.address': window.location.host,
      'server.version': version.current,
      ...known(given.values),
    },
    lists: {
      ...readings.lists,
      pages: pageRows(),
      apps,
      pinned: pinnedApps.flatMap((urn) => apps.filter(({ id }) => id === `app:${urn}`)),
      ...given.lists,
    },
  };
}
