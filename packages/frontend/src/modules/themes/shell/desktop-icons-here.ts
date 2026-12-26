import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useState, type CSSProperties } from 'react';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import {
  appsOnDesktop,
  firstIcons,
  isRemoved,
  keepPlaces,
  moveIcons,
  shownPlaces,
  type Cell,
  type DesktopIcons,
  type IconGrid,
} from '@/desktop/desktop-icons';
import { useDesktopPreferences } from '@/desktop/preferences';
import type { DropOn } from './icon-drag';
import { measureIcons } from './icon-grid';

export type DesktopIconsHere = {
  movable: boolean;
  /** They scroll with the widgets below them. */
  scrolls: boolean;
  /** An icon hangs over the bin. */
  hovered: boolean;
  hover: (over: boolean) => void;
  rows: (list: string) => WidgetRow[];
  styleOf: (id: string | undefined) => CSSProperties | undefined;
  /** The first of them is the one under the pointer. */
  drop: (ids: string[], place: NonNullable<DropOn>) => void;
  remove: (ids: string[]) => void;
};

/** The icons of a desktop with a Recycle Bin: which there are and where they stand. Without a bin all of it stays as the theme lists it. */
export function useDesktopIcons({
  on,
  lists,
  small,
  scrolls,
  area,
  sorted,
  discard,
  remove,
}: {
  on: boolean;
  lists: Partial<Record<string, readonly WidgetRow[]>>;
  small: boolean;
  scrolls: boolean;
  area: { width: number; height: number };
  sorted: boolean;
  discard: (ids: string[]) => void;
  remove: (ids: string[]) => void;
}): DesktopIconsHere {
  const { preferences, update, syncState } = useDesktopPreferences();
  const { workspace } = preferences;
  const icons = on ? workspace.desktopIcons : undefined;
  const { pinnedApps } = workspace;
  const { data, isFetchedAfterMount, isStale } = useQuery({ ...getInstalledAppsOptions(), enabled: on, staleTime: 15_000 });
  const installed = data?.installed;
  const [hovered, hover] = useState(false);
  const [grid, setGrid] = useState<IconGrid>();
  const save = (desktopIcons: DesktopIcons) => update({ workspace: { ...workspace, desktopIcons } });

  // From here on an app that is installed gets an icon. The ones that are there already keep the desktop as it was.
  const begins = on && !workspace.desktopIcons && syncState === 'saved' && (isFetchedAfterMount || !isStale) ? installed : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: It is written down once, when both are known.
  useEffect(() => {
    if (begins) save(firstIcons(begins));
  }, [begins]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A desktop of another size has another number of cells.
  useLayoutEffect(() => {
    const now = on && !small ? measureIcons() : null;
    setGrid((before) =>
      now && !(before?.columns === now.columns && before.rows === now.rows) ? { columns: now.columns, rows: now.rows } : now ? before : undefined,
    );
  }, [on, small, area.width, area.height]);

  const rows = (list: string): WidgetRow[] => {
    const plain = [...(lists[list] ?? [])];
    if (!icons) return plain;
    if (list !== 'pinned') return plain.filter(({ id }) => !isRemoved(icons, String(id)));
    const byId = new Map((lists.apps ?? []).map((row) => [row.id, row]));
    return appsOnDesktop(icons, installed ?? [], pinnedApps).flatMap((urn) => {
      const row = byId.get(`app:${urn}`);
      return row ? [row] : [];
    });
  };
  const there = Object.keys(icons?.places ?? {}).filter((id) => !isRemoved(icons, id));
  const places = grid ? shownPlaces(icons, there, grid) : new Map<string, Cell>();

  // An icon that came later keeps the free cell it was given.
  const arranged = Boolean(grid && icons?.places);
  const listed = arranged ? ['pinned', 'links', 'pages'].flatMap((list) => (lists[list] ? rows(list) : [])).map(({ id }) => String(id)) : [];
  const loose = listed.filter((id) => !icons?.places?.[id]).join(' ');
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only an icon without a place starts this.
  useEffect(() => {
    if (!loose || !icons || syncState === 'loading') return;
    const now = measureIcons();
    if (now && loose.split(' ').some((id) => now.cells.has(id))) save(keepPlaces(icons, now.cells));
  }, [loose, arranged, syncState === 'loading']);

  return {
    movable: on,
    scrolls,
    hovered,
    hover,
    rows,
    remove,
    styleOf: (id) => {
      const cell = id && places.get(id);
      if (cell) return { gridColumn: cell[0], gridRow: cell[1] };
      // The icons from before stay where they are, so a new one comes after all of them.
      return icons && !sorted && id?.startsWith('app:') && !pinnedApps.includes(id.slice(4)) ? { order: 1 } : undefined;
    },
    drop: (ids, place) => {
      if ('bin' in place) return discard(ids);
      const now = measureIcons();
      if (!now || small || !installed) return;
      const wanted = now.cellAt(place.x, place.y);
      const before = now.cells.get(ids[0] ?? '');
      if (before && before.join() === wanted.join()) return;
      save(moveIcons(icons ?? firstIcons(installed), ids, wanted, now.cells, now));
    },
  };
}
