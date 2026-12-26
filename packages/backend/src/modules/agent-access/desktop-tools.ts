import { releasePicture } from '../desktop-preferences/wallpaper-search';
import { type DesktopWidget, furthestDesktopWidget, maximumDesktopWidgets } from '@runtipi/common/schemas/desktop-widgets';
import { deskSizes } from '@runtipi/common/schemas/theme/basics';
import { drawnPlaces, maximumPlacements, placeSizes, type WidgetPlacement } from '@runtipi/common/schemas/widgets';
import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import { toolbarActionIds } from '@runtipi/common/schemas/workspace-layout';
import type { LookChange } from '@runtipi/common/schemas/look-change';
import { revisionOf } from '@/common/revision';
import { isRecord } from '@/common/values';
import type { AgentApi } from './agent-api';
import type { Effect } from './agent-effects';
import { type ToolInput, ToolError } from './agent-input';
import type { Tool } from './agent-tools';
import { learnColours, lookSeen, undoLook } from './look-state';
import { applyWallpaper, naming, pictureChoice, lookChanging, lookReading } from './look-tools';
import {
  barsView,
  type CardId,
  cards,
  checkedState,
  type Desk,
  deskWidgets,
  firstIcons,
  fullSize,
  homeIds,
  homeView,
  type Icons,
  iconsView,
  isCard,
  lookChange,
  lookRows,
  type Named,
  pictures,
  readDesk,
  same,
  stateOf,
  saveDesk,
  screenOf,
  type State,
  tileId,
  undoHint,
  wallpaperView,
  windowsView,
  type Workspace,
} from './desk';

type Input = Record<string, unknown>;
export type Planned = { next: State; note?: string | undefined };

const plainName = (text: string) => text.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, '');
/** One thing by its id or by what people call it. */
export function find<T extends Named>(wanted: unknown, list: readonly T[]): T | undefined {
  const text = String(wanted).trim();
  const exact = list.find(({ id }) => id === text);
  if (exact) return exact;
  const name = plainName(text);
  if (!name) return;
  for (const fits of [
    (one: T) => plainName(one.name) === name || plainName(one.id.split(':')[0] ?? '') === name || plainName(one.id) === name,
    (one: T) => plainName(one.name).startsWith(name),
    (one: T) => plainName(one.name).includes(name),
  ]) {
    const found = list.filter(fits);
    if (found.length === 1) return found[0];
    if (found.length > 1) throw new ToolError(`"${text}" can mean ${listed(found)}. Use its id.`);
  }
  return;
}
const listed = (list: readonly Named[]) =>
  list.map(({ id, name }) => (plainName(id) === plainName(name) ? id : `${name} (${id})`)).join(', ') || 'none';
function requireAppId(wanted: unknown, id: string | undefined, omitted?: number) {
  if (omitted && (!id || String(wanted).trim() !== id))
    throw new ToolError('The installed app list is incomplete. Use the full id (name:store) from list_apps.');
}

export function findApp(wanted: unknown, apps: readonly Named[], omitted?: number) {
  const found = find(wanted, apps);
  requireAppId(wanted, found?.id, omitted);
  if (found) return found;
  throw new ToolError(`No installed app is called "${wanted}". Installed: ${listed(apps)}. Use search_apps and install_app for one that is missing.`);
}

const edit = stateOf;

function changeWindows(desk: Desk, input: Input): Planned {
  const next = edit(desk);
  const launch = next.preferences.appLaunch;
  const { window, opens, reset, x, y, width, height } = input;
  const sized = [x, y, width, height].some((value) => value !== undefined);
  if (opens === undefined && !reset && !sized) throw new ToolError('Say what to change: opens, a size, a position, or reset.');
  if (sized && (opens === 'tab' || opens === 'maximized'))
    throw new ToolError(
      `An app that opens ${opens === 'tab' ? 'in a tab' : 'full size'} has no size of its own. Leave out either opens or the size.`,
    );
  if (window === undefined && !sized && !reset && (opens === 'window' || opens === 'tab')) {
    launch.mode = opens;
    const own = Object.entries(launch.apps).filter(([, one]) => one.mode && one.mode !== opens);
    return {
      next,
      note:
        opens === 'window' && own.length
          ? `These keep their own choice: ${own.map(([id]) => desk.apps.find((one) => one.id === id)?.name ?? id).join(', ')}.`
          : 'Windows that are open now stay as they are.',
    };
  }
  const targets = window === undefined ? desk.apps : [findApp(window, desk.apps, desk.omitted)];
  const wantsWindow = opens !== 'tab' && opens !== 'default' && (opens !== undefined || sized);
  const others: string[] = [];
  if (launch.mode === 'tab' && wantsWindow) {
    // With tabs for all apps nothing opens in a window. The others keep what they have.
    launch.mode = 'window';
    for (const { id, name } of desk.apps)
      if (!targets.some((one) => one.id === id)) {
        launch.apps[id] = { ...launch.apps[id], mode: 'tab' };
        others.push(name);
      }
  }
  const screen = screenOf(
    desk.preferences ? Object.values(desk.preferences.appLaunch.apps).flatMap(({ bounds }) => (bounds && bounds.width < 8192 ? [bounds] : [])) : [],
  );
  for (const { id } of targets) {
    const { mode, bounds, ...rest } = launch.apps[id] ?? {};
    const own = bounds && bounds.width < 8192 ? bounds : undefined;
    const wide = Number(width ?? own?.width ?? Math.min(1280, Math.round(screen.width * 0.92)));
    const high = Number(height ?? own?.height ?? Math.min(900, Math.round(screen.height * 0.94)));
    const centred = (room: number, size: number) => Math.max(0, Math.round((room - size) / 2));
    const kept = (value: number | undefined, size: number, room: number) =>
      value !== undefined && value + size <= room ? value : centred(room, size);
    const place = sized
      ? {
          x: Number(x ?? kept(own?.x, wide, screen.width)),
          y: Number(y ?? kept(own?.y, high, screen.height)),
          width: wide,
          height: high,
        }
      : opens === 'maximized'
        ? fullSize
        : reset || (opens === 'window' && !own)
          ? undefined
          : bounds;
    const way = opens === 'default' ? undefined : opens === 'tab' ? 'tab' : wantsWindow ? 'window' : mode;
    const entry = { ...rest, ...(way && { mode: way as 'window' | 'tab' }), ...(place && { bounds: place }) };
    if (Object.keys(entry).length) launch.apps[id] = entry;
    else delete launch.apps[id];
  }
  const note = [
    ...(others.length ? [`All apps opened in tabs. ${others.join(', ')} still do.`] : []),
    ...(launch.mode === 'tab' && opens === 'default' ? ['All apps open in new tabs, so this one does too.'] : []),
    ...(sized ? ['On a smaller screen the window is cut down to the room there is.'] : []),
    'It counts from the next time the app is opened. An app that the browser cannot show inside of Orbis still opens in a tab.',
  ];
  return { next, note: note.join(' ') };
}

async function changeWallpaper(desk: Desk, input: Input, api: AgentApi): Promise<Planned> {
  const next = edit(desk);
  const { picture, fit, x, y, dim, blur } = input;
  if (!Object.keys(input).length) throw new ToolError('Say what to change: picture, fit, x, y, dim or blur.');
  const chosen = picture ?? input.wallpaper;
  if (picture !== undefined && input.wallpaper !== undefined) throw new ToolError('Choose just one picture.');
  if (desk.decided.includes('wallpaper') && (!desk.theme.theme || !chosen || [fit, x, y, dim, blur].some((value) => value !== undefined)))
    throw new ToolError('The current theme brings its own background and decides how it fits. Give just a wallpaper search id for a copy.');
  await applyWallpaper(desk, next, chosen, input.name, api);
  const { preferences } = next;
  preferences.appearance ??= {};
  const { appearance } = preferences;
  Object.assign(
    appearance,
    Object.fromEntries(
      Object.entries({ wallpaperFit: fit, wallpaperX: x, wallpaperY: y, wallpaperDim: dim, wallpaperBlur: blur }).filter(
        ([, value]) => value !== undefined,
      ),
    ),
  );
  return { next };
}

function changeBars(desk: Desk, input: Input): Planned {
  const next = edit(desk);
  const { top, bottom, hides, add, remove } = input;
  if (!Object.keys(input).length) throw new ToolError('Say what to change: top, bottom or hides.');
  if (add !== undefined || remove !== undefined) {
    const here = barsView(desk)
      .top.map(({ name }) => name)
      .join(', ');
    const wanted = String(add ?? remove);
    if (remove !== undefined) {
      const item = find(wanted, barsView(desk).top);
      throw new ToolError(
        item
          ? `${item.name} belongs to the top bar and cannot be removed, only moved with top.`
          : `There is no "${wanted}" in the bars, so there is nothing to remove. The top bar has ${here}. Widgets are on Home, see get_home.`,
      );
    }
    if (!drawnPlaces.includes('bar'))
      throw new ToolError(
        `This version of Orbis cannot show widgets such as "${wanted}" in its bars. The top bar has ${here}. Offer to put it on Home with change_home instead.`,
      );
  }
  if (desk.decided.includes('bars'))
    throw new ToolError('The current theme brings its own bars. Choose another theme or the Orbis look with choose_look first.');
  const { preferences } = next;
  if (Array.isArray(top)) {
    if (new Set(top).size !== top.length) throw new ToolError('Name every item of the top bar once.');
    const now = preferences.toolbarOrder ?? [...toolbarActionIds];
    preferences.toolbarOrder = [...top, ...now.filter((id) => !top.includes(id))] as typeof now;
  }
  preferences.appearance ??= {};
  if (bottom !== undefined) preferences.appearance.dockSize = bottom === 'corner' ? 'compact' : 'comfortable';
  if (hides !== undefined) Object.assign(preferences.appearance, { dockAutoHide: hides === 'automatic', dockCompactOnScroll: hides !== 'never' });
  return { next };
}

const otherWords: Record<string, string> = {
  storage: 'disks',
  disk: 'disks',
  diskspace: 'disks',
  drives: 'disks',
  cpu: 'system-load',
  ram: 'system-load',
  memory: 'system-load',
  load: 'system-load',
  network: 'system-load',
  battery: 'system-load',
  ai: 'ai-usage',
  time: 'clock',
  updates: 'available-updates',
  tasks: 'recent-tasks',
};
const cardNames: (Named & { card: CardId })[] = (Object.keys(cards) as CardId[]).map((card) => ({
  id: cards[card].name.toLowerCase().replaceAll(' ', '-'),
  name: cards[card].name,
  card,
}));
const spans = (size: WidgetSize, columns: number, card?: CardId) =>
  size === 'small' ? 1 : card === 'applications' && size === 'large' ? Math.min(4, columns) : 2;

function meant(text: string) {
  const key = plainName(text.replace(/\b(widget|card|app|tile)\b/gi, ''));
  if (Object.hasOwn(otherWords, key)) return otherWords[key] as string;
  return /\b(widget|card|tile)\b/i.test(text) ? text.replace(/\s*\b(widget|card|tile)\b\s*/gi, '') : text;
}

type Thing =
  | { kind: 'tile'; id: string; name: string; sizes: readonly WidgetSize[]; widget?: string }
  | { kind: 'widget'; id: string; name: string; sizes: readonly WidgetSize[] }
  | { kind: 'app'; id: string; name: string };

/** What somebody means by a word: something on Home, a widget or an app. "storage" is the space on the disks, never the card with the last tasks. */
function thing(wanted: unknown, state: State, desk: Desk, instance = false): Thing {
  const text = String(wanted).trim();
  const word = meant(text);
  const here = homeView(state, desk).tiles;
  const byId = here.find(({ id }) => id === text && !isCard(text));
  if (byId?.widget) {
    const sizes = desk.widgets.find(({ id }) => id === byId.widget)?.sizes ?? [byId.size];
    return { kind: 'tile', id: byId.id, name: byId.name, sizes, widget: byId.widget };
  }
  const known = [...cardNames, ...desk.widgets, ...desk.apps].filter(({ id }) => id !== '');
  const fits = (list: readonly Named[]) =>
    list.filter(({ id, name }) => [id, name, id.split(':')[0] ?? ''].some((one) => plainName(one) === plainName(word)));
  const exact = fits(known);
  const found = exact.length === 1 ? exact[0] : find(word, known);
  if (!found)
    throw new ToolError(
      `Orbis has nothing called "${text}" for Home. On Home now: ${here.map(({ name }) => name).join(', ') || 'nothing'}. Widgets: ${listed(desk.widgets)}. Cards: ${listed(cardNames)}. Or name an installed app, see list_apps. A new widget starts with get_widget_guide.`,
    );
  if ('card' in found) return { kind: 'tile', id: found.card as CardId, name: found.name, sizes: cards[found.card as CardId].sizes };
  const widget = desk.widgets.find((one) => one === found);
  if (!widget) {
    requireAppId(wanted, found.id, desk.omitted);
    return { kind: 'app', id: found.id, name: found.name };
  }
  const sizes = widget.sizes.filter((size) => placeSizes.home.includes(size));
  const placed = here.filter((one) => one.widget === widget.id);
  if (placed.length > 1 && !instance)
    throw new ToolError(
      `${widget.name} is on Home ${placed.length} times. Name one by its id: ${placed.map(({ id, size }) => `${id} (${size})`).join(', ')}.`,
    );
  const [one] = placed;
  return one && !instance
    ? { kind: 'tile', id: one.id, name: widget.name, sizes, widget: widget.id }
    : { kind: 'widget', id: widget.id, name: widget.name, sizes };
}

type Grid = NonNullable<Workspace['grid']>;
type View = NonNullable<Grid['wide']>;
const views = ['wide', 'middle', 'phone'] as const;

/** Beside another tile when there is room in its row, and otherwise under it. */
function placeIn(view: View, id: string, size: (id: string) => number, ref: { id: string; before: boolean } | undefined): View {
  const others = view.tiles.filter((one) => one.id !== id);
  const at = others.findIndex((one) => one.id === ref?.id);
  const other = others[at];
  // Without a place the browser finds the best free one.
  if (!ref || !other) return { ...view, tiles: others };
  const [w, wide] = [size(id), other.w ?? size(other.id)];
  const edge = view.columns === 6 && other.x < 4 ? 4 : view.columns;
  if (ref.before) {
    const x = other.x;
    const shifted = x + w + wide <= edge ? { ...other, x: x + w } : other;
    return { ...view, tiles: [...others.slice(0, at), { id, x: Math.min(x, view.columns - w) }, shifted, ...others.slice(at + 1)] };
  }
  const x = other.x + wide + w <= edge ? other.x + wide : Math.min(other.x, view.columns - w);
  return { ...view, tiles: [...others.slice(0, at + 1), { id, x }, ...others.slice(at + 1)] };
}

function saveOrder(state: State, order: readonly string[]) {
  const { workspace } = state.preferences;
  const shown = order.filter(isCard);
  let next = 0;
  workspace.order = workspace.order.map((id) => (shown.includes(id) ? (shown[next++] ?? id) : id));
  if (state.home.widgets.length) state.home.order = [...order];
  else delete state.home.order;
}

function putTile(state: State, id: string, ref: { id: string; before: boolean } | undefined, moves: boolean) {
  const { workspace } = state.preferences;
  const known = homeIds(state).includes(id);
  if (isCard(id)) workspace.hidden = workspace.hidden.filter((card) => card !== id);
  const sizeOf = (columns: number) => (one: string) => {
    const small = isCard(one) && workspace.grid?.small?.some((card) => card === one);
    const size = isCard(one) ? (small ? 'medium' : 'large') : (state.home.widgets.find(({ key }) => tileId(key) === one)?.size ?? 'small');
    return spans(size, columns, isCard(one) ? one : undefined);
  };
  const order = homeIds(state).filter((one) => one !== id);
  const at = ref ? order.indexOf(ref.id) + (ref.before ? 0 : 1) : known ? homeIds(state).indexOf(id) : order.length;
  order.splice(at, 0, id);
  for (const name of views) {
    const view = workspace.grid?.[name];
    if (!view || !workspace.grid) continue;
    const size = sizeOf(view.columns);
    workspace.grid[name] =
      moves || !known
        ? placeIn(view, id, size, ref)
        : { ...view, tiles: view.tiles.map((one) => (one.id === id ? { id, x: Math.min(one.x, view.columns - size(id)) } : one)) };
  }
  saveOrder(state, order);
}

/** Cards only have a size on a Home that is arranged. */
function arrange(state: State) {
  const { workspace } = state.preferences;
  const grid: Grid = { version: 1, ...workspace.grid };
  const ids = homeIds(state);
  const column = (columns: number) => ({
    applications: 0,
    activity: columns === 6 ? 4 : 0,
    storage: columns === 4 ? 2 : 0,
    attention: columns === 6 ? 2 : 0,
  });
  for (const [name, columns] of [
    ['wide', ids.includes('activity') ? 6 : 4],
    ['middle', 4],
    ['phone', 2],
  ] as const)
    grid[name] ??= { columns, tiles: ids.filter(isCard).map((id) => ({ id, x: column(columns)[id] })) };
  workspace.grid = grid;
}

function removeTile(state: State, id: string) {
  const { workspace } = state.preferences;
  if (isCard(id)) workspace.hidden = [...workspace.hidden, id];
  else state.home.widgets = state.home.widgets.filter(({ key }) => tileId(key) !== id);
  for (const name of views) {
    const view = workspace.grid?.[name];
    if (view && workspace.grid) workspace.grid[name] = { ...view, tiles: view.tiles.filter((one) => one.id !== id) };
  }
  if (workspace.grid?.only) delete workspace.grid.only[id.slice(2)];
  saveOrder(
    state,
    homeIds(state).filter((one) => one !== id),
  );
}

const choiceLists = ['disks', 'ai-tools'];
/** What a widget can show alone, by the names the interface offers. */
async function choicesOf(api: AgentApi, widget: string | undefined, desk: Desk): Promise<string[]> {
  const list = desk.widgets.find(({ id }) => id === widget)?.data.find((name) => choiceLists.includes(name));
  if (!list) return [];
  const reading = await api.get('/widgets/sources/:name', { name: list === 'disks' ? 'disks' : 'ai-usage' }).catch(() => null);
  const rows = isRecord(reading) && isRecord(reading.lists) && Array.isArray(reading.lists[list]) ? (reading.lists[list] as unknown[]) : [];
  return rows.flatMap((row) => (isRecord(row) && typeof row.title === 'string' ? [row.title] : []));
}

async function changeHome(desk: Desk, input: Input, api: AgentApi): Promise<Planned> {
  const next = edit(desk);
  const { workspace } = next.preferences;
  const changes = [...((input.changes ?? []) as Input[])];
  if (input.pin !== undefined && input.unpin !== undefined) throw new ToolError('Use pin or unpin in one call.');
  if (input.pin !== undefined || input.unpin !== undefined) {
    const target = findApp(input.pin ?? input.unpin, desk.apps, desk.omitted);
    changes.push({ item: target.id, do: input.pin !== undefined ? 'put' : 'remove' });
  }
  if (!changes.length && input.show_all_apps === undefined && !input.reset)
    throw new ToolError('Say what to change: changes, show_all_apps or reset.');
  const notes = new Set<string>();
  if (input.reset) {
    const only = workspace.grid?.only;
    Object.assign(workspace, {
      order: ['applications', 'activity', 'storage', 'attention'],
      hidden: [],
      wide: ['applications'],
      grid: { version: 1, ...(only && { only }) },
    });
    next.preferences.toolbarOrder = [...toolbarActionIds];
    if (next.home.widgets.length) next.home = { widgets: next.home.widgets };
    notes.add('Widgets and pinned apps stay. The top bar has its standard order again too.');
  }
  for (const change of changes) {
    const { do: does = 'put', size, only, another } = change;
    if (change.before !== undefined && change.after !== undefined) throw new ToolError('Give before or after, not both.');
    const target = thing(change.item, next, desk, another === true);
    const near = change.before ?? change.after;
    if (target.kind === 'app') {
      if (size !== undefined || only !== undefined)
        throw new ToolError(`${target.name} is an app. Apps on Home have one size. Resize the Applications card instead.`);
      const pins = workspace.pinnedApps ?? [];
      if (does === 'remove') {
        if (!pins.includes(target.id))
          throw new ToolError(
            `${target.name} is not pinned on Home. ${
              workspace.showAllApps
                ? 'It shows because Home shows all apps: use show_all_apps false.'
                : `Pinned: ${
                    homeView(next, desk)
                      .pinned.map(({ name }) => name)
                      .join(', ') || 'none'
                  }.`
            }`,
          );
        workspace.pinnedApps = pins.filter((one) => one !== target.id);
        if (workspace.showAllApps) notes.add(`${target.name} still shows, because Home shows all apps.`);
        continue;
      }
      let others = pins.filter((one) => one !== target.id);
      const ref = near === undefined ? undefined : thing(near, next, desk);
      if (ref && ref.kind !== 'app')
        throw new ToolError(`Apps stand inside of the Applications card, so ${target.name} can only stand next to another app.`);
      if (ref && !others.includes(ref.id)) {
        if (workspace.showAllApps) others = [...others, ref.id];
        else notes.add(`${ref.name} is not on Home, so ${target.name} is the last app.`);
      }
      const at =
        ref && others.includes(ref.id)
          ? others.indexOf(ref.id) + (change.before === undefined ? 1 : 0)
          : pins.includes(target.id) && !ref
            ? pins.indexOf(target.id)
            : others.length;
      others.splice(at, 0, target.id);
      workspace.pinnedApps = others;
      if (workspace.hidden.includes('applications')) putTile(next, 'applications', undefined, false);
      continue;
    }
    if (does === 'remove') {
      const shown = homeIds(next).includes(target.id);
      if (target.kind === 'widget' || !shown)
        throw new ToolError(
          `${target.name} is not on Home. On Home now: ${
            homeView(next, desk)
              .tiles.map(({ name }) => name)
              .join(', ') || 'nothing'
          }.`,
        );
      removeTile(next, target.id);
      continue;
    }
    if (size !== undefined && !target.sizes.includes(size as WidgetSize))
      throw new ToolError(`${target.name} has the sizes ${target.sizes.join(', ')}, not ${size}.`);
    const ref = near === undefined ? undefined : thing(near, next, desk);
    if (ref && (ref.kind !== 'tile' || !homeIds(next).includes(ref.id)))
      throw new ToolError(
        `${ref.name} is not a tile on Home, so nothing can stand next to it. On Home now: ${
          homeView(next, desk)
            .tiles.map(({ name }) => name)
            .join(', ') || 'nothing'
        }. ${ref.kind === 'app' ? 'Apps stand inside of the Applications card.' : 'Put it there first, in the same call.'}`,
      );
    let id = target.id;
    if (target.kind === 'widget') {
      if (next.home.widgets.length >= maximumPlacements) throw new ToolError(`Home holds ${maximumPlacements} widgets. Remove one first.`);
      const wanted = (size ?? (target.sizes.includes('medium') ? 'medium' : target.sizes[0])) as WidgetSize | undefined;
      if (!wanted) throw new ToolError(`${target.name} has no size that fits on Home.`);
      const placement: WidgetPlacement = {
        key: revisionOf([desk.homeRevision, target.id, next.home.widgets.length]).slice(0, 16),
        widget: target.id,
        size: wanted,
      };
      next.home.widgets = [...next.home.widgets, placement];
      id = tileId(placement.key);
      putTile(next, id, ref && { id: ref.id, before: change.before !== undefined }, true);
    } else {
      if (size !== undefined && isCard(id)) {
        arrange(next);
        const small = (workspace.grid?.small ?? []).filter((card) => card !== id);
        if (workspace.grid) workspace.grid.small = [...small, ...(size === 'medium' && id !== 'attention' ? [id] : [])];
      } else if (size !== undefined)
        next.home.widgets = next.home.widgets.map((one) => (tileId(one.key) === id ? { ...one, size: size as WidgetSize } : one));
      if (ref?.id === id) throw new ToolError(`${target.name} cannot stand next to itself.`);
      putTile(next, id, ref && { id: ref.id, before: change.before !== undefined }, Boolean(ref));
    }
    if (only !== undefined) {
      const placed = next.home.widgets.find(({ key }) => tileId(key) === id);
      const choices = await choicesOf(api, placed?.widget, desk);
      const found = only === 'all' ? undefined : choices.find((one) => plainName(one) === plainName(String(only)));
      if (!placed || !choices.length) throw new ToolError(`${target.name} cannot show just one thing. Leave out only.`);
      if (only !== 'all' && !found) throw new ToolError(`${target.name} can show only one of ${choices.join(', ')}, or all.`);
      workspace.grid = { version: 1, ...workspace.grid };
      const { [placed.key]: _before, ...rest } = workspace.grid.only ?? {};
      workspace.grid.only = found === undefined ? rest : { ...rest, [placed.key]: found };
    }
  }
  if (input.show_all_apps !== undefined) workspace.showAllApps = input.show_all_apps === true;
  return { next, note: [...notes].join(' ') || undefined };
}

function changeIcons(desk: Desk, input: Input): Planned {
  if (!desk.classic)
    throw new ToolError(
      'The look in use has no icons on the desktop. Only classic themes with a Recycle Bin do: list_themes shows them and choose_look chooses one. In this look, pin apps to Home with change_home.',
    );
  const next = edit(desk);
  const { workspace } = next.preferences;
  let icons: Icons = structuredClone(workspace.desktopIcons ?? firstIcons(desk));
  const all = [
    ...desk.apps.map(({ id, name, made }) => ({ id: `app:${id}`, name, made })),
    ...desk.links.map((link) => ({ ...link, made: undefined })),
  ];
  const now = () => {
    workspace.desktopIcons = icons;
    return iconsView(next, desk);
  };
  const back = (id: string) => {
    const { [id]: _gone, ...removed } = icons.removed ?? {};
    const place = icons.places?.[id];
    const taken = place && now().some((one) => one.id !== id && same(one.place, place));
    const { [id]: _place, ...places } = icons.places ?? {};
    icons = { ...icons, removed, ...(taken && { places }) };
  };
  if (input.arrange === true) {
    const { places: _places, ...rest } = icons;
    icons = rest;
  }
  for (const change of (input.changes ?? []) as Input[]) {
    const { do: does, icon: wanted, column, row } = change;
    if (wanted === undefined) {
      const binned = now().filter((one) => one.binned);
      if (does !== 'restore' && does !== 'empty-bin') throw new ToolError('Name the icon: an app or a link.');
      if (!binned.length)
        throw new ToolError('The Recycle Bin is empty, so there is nothing to put back. get_desktop with show icons lists what is on the desktop.');
      if (does === 'restore') for (const { id } of binned) back(id);
      else icons.removed = Object.fromEntries(Object.entries(icons.removed ?? {}).map(([id, entry]) => [id, { ...entry, gone: true as const }]));
      continue;
    }
    const icon = find(wanted, all) ?? find(`app:${wanted}`, all);
    if (!icon) throw new ToolError(`There is no app or link called "${wanted}". There are ${listed(all)}.`);
    const { id } = icon;
    if (id.startsWith('app:') && wanted !== id) requireAppId(wanted, id.slice(4), desk.omitted);
    const shown = now().find((one) => one.id === id);
    if (does === 'remove') {
      if (!shown) throw new ToolError(`${icon.name} has no icon on the desktop. get_desktop with show icons lists them.`);
      if (!shown.binned) icons.removed = { ...icons.removed, [id]: { at: Date.now(), ...(icon.made !== undefined && { made: icon.made }) } };
      continue;
    }
    if (does === 'empty-bin') throw new ToolError('empty-bin empties the whole bin. Leave out icon.');
    if (!shown || shown.binned) {
      back(id);
      if (!now().some((one) => one.id === id)) icons.added = [...(icons.added ?? []).filter((one) => one !== id), id];
    }
    if (column === undefined && row === undefined) continue;
    if (column === undefined || row === undefined) throw new ToolError('Give column and row together. Both start with 1 at the top left.');
    const cell: [number, number] = [Number(column), Number(row)];
    const there = now().find((one) => one.id !== id && !one.binned && same(one.place, cell));
    if (there) throw new ToolError(`${there.name} stands there already. Move it first with do place, or choose another place.`);
    icons.places = { ...icons.places, [id]: cell };
  }
  workspace.desktopIcons = icons;
  return { next, note: 'Places outside of the screen flow in with the other icons.' };
}

const noDeskWidgets =
  'The look in use has no widgets on a desktop. Themes with a desktop of icons can have them, such as Orbis XP and Orbis 2000: choose_look chooses one. In this look, use change_home.';
async function changeDeskWidgets(desk: Desk, input: Input, api: AgentApi): Promise<Planned> {
  if (!desk.hasWidgets) throw new ToolError(noDeskWidgets);
  const changes = (input.changes ?? []) as Input[];
  if (!changes.length && !input.reset) throw new ToolError('Say what to change: changes or reset.');
  const next = edit(desk);
  const { workspace } = next.preferences;
  if (input.reset) delete workspace.desktopWidgets;
  let widgets = deskWidgets(next);
  const nameOf = ({ widget }: DesktopWidget) => desk.widgets.find(({ id }) => id === widget)?.name ?? widget;
  for (const { do: does = 'add', widget: wanted, size, only, side, x, y } of changes) {
    const text = String(wanted).trim();
    const byKey = widgets.find(({ key }) => key === text);
    const known = byKey ? undefined : find(meant(text), desk.widgets);
    if (!byKey && !known) throw new ToolError(`There is no widget called "${text}". There are ${listed(desk.widgets)}.`);
    const here = byKey ? [byKey] : widgets.filter(({ widget }) => widget === known?.id);
    const name = byKey ? nameOf(byKey) : String(known?.name);
    if (does !== 'add') {
      if (!here.length)
        throw new ToolError(`${name} is not on the desktop. There now: ${widgets.map(nameOf).join(', ') || 'nothing'}. do add puts it there.`);
      if (here.length > 1)
        throw new ToolError(
          `${name} is on the desktop ${here.length} times. Name one by its id: ${here.map((one) => `${one.key} (${one.size})`).join(', ')}.`,
        );
    }
    const [current] = does === 'add' ? [] : here;
    if (does === 'remove') {
      widgets = widgets.filter((one) => one !== current);
      continue;
    }
    const id = current?.widget ?? byKey?.widget ?? known?.id ?? '';
    const own = desk.widgets.find((one) => one.id === id)?.sizes ?? [];
    const sizes = deskSizes.filter((one) => own.includes(one));
    if (does === 'change' && [size, only, side, x, y].every((value) => value === undefined))
      throw new ToolError(`Say what changes about ${name}: size, side with x and y, or only.`);
    if (size !== undefined && !sizes.some((one) => one === size)) throw new ToolError(`${name} has the sizes ${sizes.join(', ')}, not ${size}.`);
    const kept = (size as DesktopWidget['size'] | undefined) ?? current?.size ?? sizes[0];
    if (!kept) throw new ToolError(`${name} has no size that fits on the desktop.`);
    if (!current && widgets.length >= maximumDesktopWidgets)
      throw new ToolError(`The desktop holds ${maximumDesktopWidgets} widgets. Remove one first.`);
    const moves = [side, x, y].some((value) => value !== undefined);
    if (moves && ((x ?? current?.at?.x) === undefined || (y ?? current?.at?.y) === undefined))
      throw new ToolError('Give x and y together. x counts from the side, y from the top.');
    let shows = current?.only;
    if (only !== undefined) {
      const choices = await choicesOf(api, id, desk);
      if (!choices.length) throw new ToolError(`${name} cannot show just one thing. Leave out only.`);
      shows = only === 'all' ? undefined : choices.find((one) => plainName(one) === plainName(String(only)));
      if (only !== 'all' && !shows) throw new ToolError(`${name} can show only one of ${choices.join(', ')}, or all.`);
    }
    const at = moves
      ? {
          from: (side as 'left' | 'right' | undefined) ?? current?.at?.from ?? 'right',
          x: Number(x ?? current?.at?.x),
          y: Number(y ?? current?.at?.y),
        }
      : current?.at;
    const key = current?.key ?? revisionOf([desk.revision, id, widgets.map((one) => one.key)]).slice(0, 16);
    const placed: DesktopWidget = { key, widget: id, size: kept, ...(at && { at }), ...(shows !== undefined && { only: shows }) };
    widgets = current ? widgets.map((one) => (one === current ? placed : one)) : [...widgets, placed];
  }
  if (changes.length) workspace.desktopWidgets = widgets;
  return { next, note: 'Icons and other widgets are never covered, so a widget can stand a little beside the place that was asked for.' };
}

export type Look = {
  title: string;
  description: string;
  input: ToolInput;
  required?: string[];
  plan: (desk: Desk, input: Input, api: AgentApi) => Planned | Promise<Planned>;
};
const pixels = (what: string, minimum: number, maximum: number) => ({ type: 'integer' as const, minimum, maximum, description: what });
const item = { type: 'string', maxLength: 200 } as const;

const barFields = {
  top: {
    type: 'array',
    maxItems: toolbarActionIds.length,
    items: { type: 'string', enum: toolbarActionIds },
    description: 'First to last. What is left out follows behind. mode is light and dark, connection the server address, logout signing out.',
  },
  bottom: { type: 'string', enum: ['bar', 'corner'], description: 'A bar, or a round button in the corner' },
  hides: { type: 'string', enum: ['on scroll', 'never', 'automatic'], description: 'When the bottom bar gets out of the way' },
} as const;
const colours = lookChanging.change_colours as Look;
const changing: Record<string, Look> = {
  ...lookChanging,
  change_colours: {
    ...colours,
    input: {
      ...colours.input,
      bars: {
        type: 'object',
        properties: barFields,
        description: 'Optional layout, only where the theme allows. Set raised in each palette for bar colour.',
      },
    },
    plan: async (desk, input, api) => {
      const planned = await colours.plan(desk, input, api);
      if (isRecord(input.bars))
        planned.next.preferences = changeBars(
          { ...desk, preferences: planned.next.preferences, decided: planned.next.theme.theme ? desk.decided : [] },
          input.bars,
        ).next.preferences;
      return planned;
    },
  },
  change_windows: {
    title: 'Change how apps open',
    description:
      'Whether one app or all apps open in a window, a browser tab or full size, and the size and place of the window. Only name what changes. {window:"jellyfin", width:1200, height:800} or {window:"jellyfin", opens:"maximized"} or {opens:"tab"} for all apps.',
    input: {
      window: { ...item, description: 'App by name or id. Leave out for all apps.' },
      opens: { type: 'string', enum: ['window', 'tab', 'maximized', 'default'], description: 'default: as all apps' },
      width: pixels('Pixels. Below 420 the browser uses 420.', 240, 8191),
      height: pixels('Pixels. Below 300 the browser uses 300.', 200, 8191),
      x: pixels('Pixels from the left. Left out: it stays, or the middle.', 0, 16384),
      y: pixels('Pixels from the top. Left out: it stays, or the middle.', 0, 16384),
      reset: { type: 'boolean', description: 'Forget the size and place, so that Orbis chooses them' },
    },
    plan: changeWindows,
  },
  change_home: {
    title: 'Pin or unpin apps and change Home',
    description:
      'Pin an installed app to Home with {pin:"Jellyfin"} or unpin with {unpin:"Jellyfin"}. Use its name directly. For several changes use changes in order. Example {changes:[{item:"ai-usage", size:"small", after:"disks"}, {item:"jellyfin", after:"immich"}, {do:"remove", item:"clock"}]}.',
    input: {
      pin: { ...item, description: 'App name or name:store to pin to Home' },
      unpin: { ...item, description: 'App name or name:store to unpin from Home' },
      changes: {
        type: 'array',
        maxItems: 40,
        items: {
          type: 'object',
          required: ['item'],
          properties: {
            do: { type: 'string', enum: ['put', 'remove'], description: 'put if left out' },
            item: { ...item, description: 'Widget, card or app by name or id' },
            size: { type: 'string', enum: ['small', 'medium', 'large'] },
            before: { ...item, description: 'Stands left of this one' },
            after: { ...item, description: 'Stands right of this one, or under it' },
            only: { ...item, description: 'The one disk or service the widget shows, or all' },
            another: { type: 'boolean', description: 'A second copy of a widget that is there already' },
          },
        },
      },
      show_all_apps: { type: 'boolean', description: 'Home shows every app, not just the pinned ones' },
      reset: { type: 'boolean', description: 'The standard arrangement. Widgets and pinned apps stay.' },
    },
    plan: changeHome,
  },
  change_bars: {
    title: 'Change the bars',
    description:
      'The order of the top bar, and how the bottom bar looks and hides. Only name what changes. {top:["search","tasks"]} puts these first. {bottom:"corner", hides:"automatic"}.',
    input: {
      ...barFields,
      add: { ...item, description: 'A widget for the top bar, by name' },
      remove: { ...item, description: 'Something to take out of the bars, by name' },
    },
    plan: changeBars,
  },
  set_wallpaper: {
    title: 'Change the wallpaper',
    description:
      'Change the desktop wallpaper or how it fits. Use wallpaper with an id from search_wallpapers, even for a theme. A theme with its own background gets a new copy. Use change_colours for a whole look.',
    input: {
      picture: pictureChoice,
      wallpaper: pictureChoice,
      ...naming,
      fit: { type: 'string', enum: ['cover', 'contain'], description: 'Fill the screen, or show all of the picture' },
      x: pixels('Which part shows, percent across', 0, 100),
      y: pixels('Which part shows, percent down', 0, 100),
      dim: pixels('Percent', 0, 70),
      blur: pixels('Pixels', 0, 24),
    },
    plan: changeWallpaper,
  },
  change_desktop_icons: {
    title: 'Change the desktop icons',
    description:
      'The icons of a classic theme: place, remove to the Recycle Bin, or put back. No app is uninstalled. {changes:[{do:"place", icon:"jellyfin", column:1, row:3}, {do:"remove", icon:"immich"}, {do:"restore"}]}. restore without icon puts all back. get_desktop shows them.',
    input: {
      changes: {
        type: 'array',
        maxItems: 60,
        items: {
          type: 'object',
          required: ['do'],
          properties: {
            do: { type: 'string', enum: ['place', 'remove', 'restore', 'empty-bin'] },
            icon: { ...item, description: 'App or link by name' },
            column: pixels('1 is the left one', 1, 999),
            row: pixels('1 is the top one', 1, 999),
          },
        },
      },
      arrange: { type: 'boolean', description: 'Let all icons line up by themselves again' },
    },
    plan: changeIcons,
  },
  change_desktop_widgets: {
    title: 'Change the desktop widgets',
    description:
      'The widgets on the desktop of a classic theme, beside its icons. Home is change_home. {changes:[{do:"add", widget:"disks", size:"medium"}, {do:"change", widget:"clock", side:"right", x:12, y:200}, {do:"remove", widget:"system-load"}]}. get_desktop shows them.',
    input: {
      changes: {
        type: 'array',
        maxItems: 40,
        items: {
          type: 'object',
          required: ['widget'],
          properties: {
            do: { type: 'string', enum: ['add', 'change', 'remove'], description: 'add if left out' },
            widget: { ...item, description: 'By name, or by the id of one that is there' },
            size: { type: 'string', enum: [...deskSizes] },
            side: { type: 'string', enum: ['left', 'right'], description: 'Which side x counts from. right if left out' },
            x: pixels('Pixels from that side', 0, furthestDesktopWidget),
            y: pixels('Pixels from the top. Without a place it lines up at the right.', 0, furthestDesktopWidget),
            only: { ...item, description: 'The one disk or service the widget shows, or all' },
          },
        },
      },
      reset: { type: 'boolean', description: 'The ones a new desktop starts with' },
    },
    plan: changeDeskWidgets,
  },
};

const summary = {
  windows: (desk: Desk) => {
    const [all, ...own] = windowsView(desk, desk);
    return { all_apps_open: all?.opens, apps_with_their_own: own.map(({ name, app, opens, bounds }) => ({ app, name, opens, ...bounds })) };
  },
  wallpaper: (desk: Desk) => ({
    ...(desk.decided.includes('wallpaper') ? { decided_by_theme: true } : wallpaperView(desk)),
    choices: [...pictures, 'match-colours', ...(desk.uploaded ? ['uploaded'] : [])],
  }),
  bars: (desk: Desk) =>
    desk.decided.includes('bars')
      ? { decided_by_theme: true }
      : {
          ...barsView(desk),
          top: barsView(desk).top.map(({ id }) => id),
          widgets_in_bars: drawnPlaces.includes('bar') ? 'possible' : 'not in this version',
        },
  icons: (desk: Desk) => {
    if (!desk.classic) return 'This look has no desktop icons. Apps are pinned to Home.';
    const icons = iconsView(desk, desk);
    return {
      on_desktop: icons
        .filter(({ binned }) => !binned)
        .map(({ id, name, place }) => ({ id, name, ...(place && { column: place[0], row: place[1] }) })),
      recycle_bin: icons.filter(({ binned }) => binned).map(({ id, name }) => ({ id, name })),
    };
  },
  widgets: (desk: Desk) =>
    desk.hasWidgets
      ? {
          on_desktop: deskWidgets(desk).map(({ key, widget, size, at, only }) => ({
            id: key,
            widget,
            name: desk.widgets.find(({ id }) => id === widget)?.name ?? widget,
            size,
            ...(at ? { side: at.from, x: at.x, y: at.y } : { place: 'in line at the right' }),
            ...(only !== undefined && { shows_only: only }),
          })),
          can_be_added: desk.widgets.map(({ id, name, sizes }) => ({ widget: id, name, sizes: deskSizes.filter((one) => sizes.includes(one)) })),
        }
      : 'This look has no widgets on a desktop. They are on Home, see get_home.',
};
const parts = Object.keys(summary);

const tools: Record<string, Omit<Tool, 'access'>> = {
  ...lookReading,
  get_desktop: {
    prepares: true,
    title: 'Look at the desktop',
    description:
      'How the desktop is set up now: how apps open and where their windows are, wallpaper, bars, desktop icons and desktop widgets. Change it with change_windows, set_wallpaper, change_bars, change_desktop_icons and change_desktop_widgets. Home is in get_home, colours and themes in get_look, the rest in get_desktop_preferences.',
    input: { show: { type: 'array', maxItems: parts.length, items: { type: 'string', enum: parts }, description: 'All if left out' } },
    run: async ({ show }, { api }) => {
      const wanted = (show ?? Object.keys(summary)) as string[];
      const desk = await readDesk(api);
      return Object.fromEntries(Object.entries(summary).flatMap(([name, read]) => (wanted.includes(name) ? [[name, read(desk)]] : [])));
    },
  },
  get_home: {
    prepares: true,
    title: 'Look at Home',
    description:
      'What is on Home now, first to last: cards, widgets with their sizes and pinned apps, what is hidden, and every widget that can be added with its sizes. Change it with change_home.',
    run: async (_input, { api }) => {
      const desk = await readDesk(api);
      const { tiles, pinned, allApps } = homeView(desk, desk);
      return {
        on_home: tiles.map(({ id, name, kind, size, only, widget }) => ({
          name,
          kind,
          size,
          ...(widget && { widget, id }),
          ...(only && { shows_only: only }),
        })),
        hidden_cards: desk.preferences.workspace.hidden.map((id) => cards[id].name),
        pinned_apps: pinned,
        shows_all_apps: allApps,
        can_be_added: desk.widgets.map(({ id, name, sizes }) => ({
          widget: id,
          name,
          sizes: sizes.filter((size) => placeSizes.home.includes(size)),
        })),
        cards: Object.values(cards).map(({ name, sizes, about }) => ({ name, sizes, about })),
      };
    },
  },
  ...Object.fromEntries(
    Object.entries(changing).map(([name, { plan, ...tool }]) => [
      name,
      {
        ...tool,
        description: `${tool.description} ${undoHint}`,
        run: async (input: Input, { api }: { api: AgentApi }) => {
          const desk = await readDesk(api);
          const { next, note } = await plan(desk, input, api);
          try {
            return await saveDesk(api, desk, next, note);
          } finally {
            releasePicture(api.userId, next.photo?.id);
          }
        },
      },
    ]),
  ),
};

export type LookPlan = { newLook?: string; effects: Effect[]; look?: LookChange; seen?: string };
export async function describeLook(api: AgentApi, desk: Desk, next: State, note?: string): Promise<LookPlan> {
  if (!next.copy) await learnColours(api, desk, next.theme).catch(() => undefined);
  const checked = checkedState(next, desk);
  const effects = lookRows(desk, checked, desk);
  const look = lookChange(desk, checked, desk);
  return {
    effects: [
      ...(effects.length ? effects : [{ label: 'Look', value: 'Already like this, as now' }]),
      ...(note ? [{ label: 'Used', value: note }] : []),
    ],
    ...(Object.keys(look).length && { look }),
    ...((checked.copy || undoLook(desk, checked)) && { seen: lookSeen(desk, checked) }),
  };
}

export const lookEffects: Record<string, (input: Input, api: AgentApi) => Promise<LookPlan>> = {
  ...Object.fromEntries(
    Object.entries(changing).map(([name, { plan }]) => [
      name,
      async (input: Input, api: AgentApi) => {
        const desk = await readDesk(api);
        const { next, note } = await plan(desk, input, api);
        const result = await describeLook(api, desk, next, note);
        if (!input.name) {
          const created =
            next.copy ?? next.preferences.colours?.presets.find((one) => !desk.preferences.colours?.presets.some((old) => old.id === one.id));
          if (created) result.newLook = String(input.suggestion ?? created.name);
        }
        return result;
      },
    ]),
  ),
};

export const desktopTools: Record<string, Tool> = Object.fromEntries(
  Object.entries(tools).map(([name, tool]) => [name, { ...tool, access: 'full' as const }]),
);
