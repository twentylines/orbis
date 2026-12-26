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

type Installed = MyAppsDto['installed'];
type Links = LinksDto['links'];
export type IconQuestion =
  | { kind: 'delete-icon'; title: string; installed: boolean; run: () => void }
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
/** Moves an icon into the bin at once, as dropping it there does. */
export function throwAway(id: string, { workspace, save, installed, links }: Omit<World, 'ask'>) {
  const about = iconAbout(id, installed(), links());
  const grid = measureIcons();
  const icons = workspace.desktopIcons ?? firstIcons(installed() ?? []);
  if (about) save(removeIcon(grid ? keepPlaces(icons, grid.cells) : icons, id, Date.now(), about.made));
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
/** Puts an icon from the bin where it was dropped. */
export function takeOut(id: string, place: { x: number; y: number }, world: Omit<World, 'ask'>) {
  const { save, installed, links, workspace } = world;
  const icons = workspace.desktopIcons;
  const about = iconAbout(id, installed(), links());
  if (!about) return void toast.error(gone(id));
  if (!icons || !isRemoved(icons, id, about.made)) return;
  const grid = measureIcons();
  const back = putBack(icons, id, world, grid?.cells);
  save(grid ? moveIcon(back, id, grid.cellAt(place.x, place.y), grid.cells, grid) : back);
}
const gone = (id: string) =>
  splitId(id)[0] === 'app'
    ? 'This app is not installed any more, so its icon cannot be put back.'
    : 'This link was removed, so its icon cannot be put back.';
export function iconAction(action: IconAction, target: string, world: World): (() => void) | undefined {
  const { workspace, save, ask } = world;
  const icons = workspace.desktopIcons;
  const id = target.replace(/^bin:/, '');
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
        ? () => ask({ kind: 'delete-icon', title: about.title, installed: kind === 'app', run: () => throwAway(id, world) })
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
