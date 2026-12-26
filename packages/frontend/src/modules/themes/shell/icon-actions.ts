import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import toast from 'react-hot-toast';
import type { MyAppsDto, LinksDto } from '@/api-client';
import {
  appsOnDesktop,
  binEntries,
  emptyBin,
  firstIcons,
  isRemoved,
  keepPlaces,
  moveIcon,
  removeIcon,
  restoreIcon,
  showApp,
  type Cell,
  type DesktopIcons,
} from '@/desktop/desktop-icons';
import type { WorkspacePreferences } from '@/desktop/preferences';
import { measureIcons } from './icon-grid';
import { iconsHere, titleOf } from './icon-selection';

type Installed = MyAppsDto['installed'];
type Links = LinksDto['links'];
export type IconQuestion =
  | { kind: 'delete-icon'; title: string; installed: boolean; run: () => void }
  /** `stay` are the names of those that cannot go. */
  | { kind: 'delete-icons'; count: number; installed: boolean; stay: string[]; run: () => void }
  | { kind: 'empty-bin'; titles: string[]; run: () => void };
const iconActions = ['show-icon', 'delete-icon', 'restore-icon', 'restore-all-icons', 'empty-bin'] as const;
type IconAction = (typeof iconActions)[number];
export const isIconAction = (action: string): action is IconAction => (iconActions as readonly string[]).includes(action);

const splitId = (id: string) => [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)] as const;
function iconAbout(id: string, installed: Installed | undefined, links: Links | undefined) {
  const [kind, name] = splitId(id);
  if (kind === 'app') {
    const found = installed?.find(({ info }) => info.urn === name);
    return found && { title: found.info.name, icon: name, made: found.app.createdAt, category: found.info.categories[0] };
  }
  const link = kind === 'link' ? links?.find((entry) => String(entry.id) === name) : undefined;
  return link && { title: link.title, icon: `link:${link.iconUrl ?? ''}` };
}

/** The icons in the bin. One whose app or link is gone has nothing to come back to. */
export const binRows = (icons: DesktopIcons | undefined, installed: Installed | undefined, links: Links | undefined): WidgetRow[] =>
  binEntries(icons).flatMap(({ id, at, made }) => {
    const about = iconAbout(id, installed, links);
    if (!about || (made !== undefined && about.made !== undefined && made !== about.made)) return [];
    return [
      { id: `bin:${id}`, title: about.title, icon: about.icon, detail: 'Desktop', deleted: at, ...(about.category && { category: about.category }) },
    ];
  });

type World = {
  workspace: WorkspacePreferences;
  save: (icons: DesktopIcons) => void;
  installed: () => Installed | undefined;
  links: () => Links | undefined;
  ask: ((question: IconQuestion) => void) | null;
};
const namesOf = (ids: readonly string[]) => {
  const here = iconsHere();
  return ids.map((id) => titleOf(here.get(id)));
};
/** What a group does with those that cannot go. */
export const staying = (names: readonly string[]) =>
  `${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)} stay` : `${names[0]} stays`} on the desktop.`;
/** Moves icons into the bin at once and together, as dropping them there does. Says which of several could not go. */
export function throwAway(ids: readonly string[], { workspace, save, installed, links }: Omit<World, 'ask'>, quiet = false) {
  const [apps, known] = [installed(), links()];
  const going = ids.flatMap((id) => {
    const about = iconAbout(id, apps, known);
    return about ? [{ id, made: about.made }] : [];
  });
  const stay = ids.filter((id) => !going.some((one) => one.id === id));
  if (stay.length && ids.length > 1 && !quiet) toast(staying(namesOf(stay)));
  if (!going.length) return;
  const grid = measureIcons();
  const icons = workspace.desktopIcons ?? firstIcons(apps ?? []);
  const now = Date.now();
  save(going.reduce((left, { id, made }) => removeIcon(left, id, now, made), grid ? keepPlaces(icons, grid.cells) : icons));
}
/** Out of the bin and onto the desktop, also when what brought the icon there before is gone, such as the pin of its app. */
function putBack(
  icons: DesktopIcons,
  id: string,
  { workspace, installed }: Pick<World, 'workspace' | 'installed'>,
  taken?: ReadonlyMap<string, Cell>,
) {
  const back = restoreIcon(icons, id, taken);
  const [kind, name] = splitId(id);
  return kind !== 'app' || appsOnDesktop(back, installed() ?? [], workspace.pinnedApps).includes(name) ? back : showApp(icons, name, taken);
}
/** Puts icons from the bin where they were dropped, the first under the pointer and the others below it. */
export function takeOut(ids: readonly string[], place: { x: number; y: number }, world: Omit<World, 'ask'>) {
  const { save, installed, links, workspace } = world;
  const icons = workspace.desktopIcons;
  const about = new Map(ids.map((id) => [id, iconAbout(id, installed(), links())]));
  for (const message of new Set(ids.filter((id) => !about.get(id)).map(gone))) toast.error(message);
  const back = ids.filter((id) => about.get(id) && isRemoved(icons, id, about.get(id)?.made));
  if (!icons || !back.length) return;
  const grid = measureIcons();
  let next = back.reduce((left, id) => putBack(left, id, world, grid?.cells), icons);
  if (grid) {
    const cells = new Map(grid.cells);
    const [column, row] = grid.cellAt(place.x, place.y);
    for (const [at, id] of back.entries()) {
      const below = row - 1 + at;
      const wanted: Cell = [Math.min(grid.columns, column + Math.floor(below / grid.rows)), (below % grid.rows) + 1];
      next = moveIcon(next, id, wanted, cells, grid);
      cells.set(id, next.places?.[id] ?? wanted);
    }
  }
  save(next);
}
const gone = (id: string) =>
  splitId(id)[0] === 'app'
    ? 'This app is not installed any more, so its icon cannot be put back.'
    : 'This link was removed, so its icon cannot be put back.';
/** What an action does with several icons at once, named with spaces between them. */
function groupAction(action: IconAction, ids: readonly string[], world: World): (() => void) | undefined {
  const { workspace, save, ask } = world;
  const icons = workspace.desktopIcons;
  const [apps, known] = [world.installed(), world.links()];
  if (action === 'delete-icon' && ask) {
    const going = ids.filter((id) => iconAbout(id, apps, known));
    const stay = namesOf(ids.filter((id) => !going.includes(id)));
    if (!going.length) return () => void toast(staying(stay));
    const run = () => throwAway(ids, world, true);
    return () => ask({ kind: 'delete-icons', count: going.length, installed: going.some((id) => id.startsWith('app:')), stay, run });
  }
  if (action !== 'restore-icon' || !icons) return undefined;
  const back = ids.filter((id) => isRemoved(icons, id));
  const here = back.filter((id) => iconAbout(id, apps, known));
  return back.length
    ? () => {
        for (const message of new Set(back.filter((id) => !here.includes(id)).map(gone))) toast.error(message);
        const cells = measureIcons()?.cells;
        if (here.length) save(here.reduceRight((left, id) => putBack(left, id, world, cells), icons));
      }
    : undefined;
}
export function iconAction(action: IconAction, target: string, world: World): (() => void) | undefined {
  const { workspace, save, ask } = world;
  const icons = workspace.desktopIcons;
  const ids = target.split(' ').map((id) => id.replace(/^bin:/, ''));
  if (ids.length > 1) return groupAction(action, ids, world);
  const [id = ''] = ids;
  const about = iconAbout(id, world.installed(), world.links());
  const [kind, name] = splitId(id);
  const shown = () => measureIcons()?.cells;
  const inBin = () => binRows(icons, world.installed(), world.links());
  const onDesktop = () =>
    kind === 'link' ? !isRemoved(icons, id) : appsOnDesktop(icons, world.installed() ?? [], workspace.pinnedApps).includes(name);
  switch (action) {
    case 'show-icon':
      return about && kind === 'app' && !onDesktop() ? () => save(showApp(icons ?? firstIcons(world.installed() ?? []), name, shown())) : undefined;
    case 'delete-icon':
      return about && ask && onDesktop()
        ? () => ask({ kind: 'delete-icon', title: about.title, installed: kind === 'app', run: () => throwAway([id], world) })
        : undefined;
    case 'restore-icon':
      if (!icons || !isRemoved(icons, id, about?.made)) return undefined;
      return about ? () => save(putBack(icons, id, world, shown())) : () => void toast.error(gone(id));
    case 'restore-all-icons': {
      const rows = inBin();
      return icons && rows.length
        ? () => save(rows.reduceRight((left, row) => putBack(left, String(row.id).slice('bin:'.length), world, shown()), icons))
        : undefined;
    }
    case 'empty-bin': {
      const titles = inBin().map((row) => String(row.title));
      return icons && ask && titles.length
        ? () =>
            ask({
              kind: 'empty-bin',
              titles,
              run: () => save(emptyBin(icons, (entry) => Boolean(iconAbout(entry, world.installed(), world.links())))),
            })
        : undefined;
    }
  }
}
