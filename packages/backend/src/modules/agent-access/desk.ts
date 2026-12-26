import type { AppLaunchPreferences } from '@runtipi/common/schemas';
import {
  type BarsView,
  drawnWindow,
  type HomeTileView,
  type HomeView,
  type IconView,
  type LookChange,
  type WallpaperView,
  type WindowView,
} from '@runtipi/common/schemas/look-change';
import { choosePreset, noOwnColours } from '@runtipi/common/schemas/colour-presets';
import { type ColourPreset, colourPresets } from '@runtipi/common/schemas/colour-palette';
import { type LookPart, withSaved } from '@runtipi/common/schemas/theme/decides';
import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import type { WidgetEntry, WidgetPlaceContent, WidgetPlacement, WidgetPlaces } from '@runtipi/common/schemas/widgets';
import { toolbarActionIds } from '@runtipi/common/schemas/workspace-layout';
import { type } from 'arktype';
import { revisionOf } from '@/common/revision';
import { canonicalJson, isRecord } from '@/common/values';
import type { DesktopPreferences } from '../desktop-preferences/desktop-preferences.service';
import type { AgentApi } from './agent-api';
import type { Effect } from './agent-effects';
import { ToolError } from './agent-input';
import type { InstalledApp } from './agent-tools';
import { HIDDEN } from './agent-secrets';
import { atPaths, changedValues, checkedDesktop, decidedParts, desktop, desktopChanges, withChanges } from './desktop-changes';
import {
  colourRows,
  colourState,
  learnCopies,
  type LookDesk,
  type LookState,
  readLookState,
  saveThemeColours,
  saveWornTheme,
  undoOfLook,
  withLookBack,
} from './look-state';
import { readBack } from './read-back';
import { validate } from './tool-fields';

export type Workspace = NonNullable<DesktopPreferences['workspace']>;
export type CardId = Workspace['order'][number];
export type Preferences = DesktopPreferences & { workspace: Workspace; appLaunch: AppLaunchPreferences };
/** All that decides how the desktop of one account looks. */
export type State = LookState & { preferences: Preferences; home: WidgetPlaceContent };
export type Named = { id: string; name: string };
export type Desk = State &
  LookDesk & {
    generation: unknown;
    revision: string;
    homeRevision: string;
    decided: LookPart[];
    /** A classic theme with a Recycle Bin is in use, so the desktop has icons. */
    classic: boolean;
    apps: (Named & { made: number; status: string })[];
    widgets: (Named & { sizes: WidgetSize[]; data: string[] })[];
    links: Named[];
    /** Names the picture that was uploaded, chosen or not. */
    uploaded?: string | undefined;
  };

export const cards: Record<CardId, { name: string; sizes: readonly WidgetSize[]; about: string }> = {
  applications: { name: 'Applications', sizes: ['medium', 'large'], about: 'the pinned apps' },
  activity: { name: 'System status', sizes: ['medium', 'large'], about: 'load of the server' },
  storage: { name: 'Recent operations', sizes: ['medium', 'large'], about: 'the last tasks' },
  attention: { name: 'Needs attention', sizes: ['large'], about: 'apps that are stopped or have updates' },
};
export const isCard = (id: string): id is CardId => Object.hasOwn(cards, id);
export const toolbarNames: Record<string, string> = {
  mode: 'Light and dark',
  tasks: 'Tasks',
  battery: 'Battery',
  search: 'Search',
  connection: 'Server address',
  logout: 'Sign out',
};
export const sizeNames: Record<WidgetSize, string> = { bar: 'Bar', small: 'Small', medium: 'Medium', large: 'Large' };
export const pictures = ['frost', 'graphite', 'forest', 'stone', 'ocean', 'blush', 'burgundy', 'amber', 'orange'] as const;
const oldPictures: Record<string, string> = { sandstone: 'stone', tidal: 'ocean', canopy: 'forest' };
/** Larger than any screen: the browser cuts it down to all the room there is. */
export const fullSize = { x: 0, y: 0, width: 8192, height: 8192 };
const isFull = (bounds?: { width: number; height: number }) => Boolean(bounds && bounds.width >= 8192 && bounds.height >= 8192);

/** A copy of all that can change. */
export const stateOf = ({ preferences, home, theme, recolour }: State): State => structuredClone({ preferences, home, theme, recolour });
export const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
export const tileId = (key: string) => `w:${key}`;

export async function readDesk(api: AgentApi): Promise<Desk> {
  const [saved, theme, look, places, library, installed, links, picture] = await Promise.all([
    desktop(api),
    decidedParts(api),
    readLookState(api),
    api.get('/widgets/places') as Promise<WidgetPlaces>,
    api.get('/widgets') as Promise<{ widgets: WidgetEntry[] }>,
    api.get('/apps/installed') as Promise<{ installed: InstalledApp[] }>,
    (api.get('/links') as Promise<{ links: { id: number; title: string }[] }>).catch(() => ({ links: [] })),
    api.get('/desktop-preferences/wallpaper/info').catch(() => null),
  ]);
  return {
    ...look,
    preferences: saved.preferences as Preferences,
    generation: saved.generation,
    revision: saved.revision,
    home: places.places.home ?? { widgets: [] },
    homeRevision: places.revisions.home,
    decided: theme.parts,
    classic: theme.classic,
    apps: installed.installed.map(({ app, info }) => ({
      id: String(info.urn),
      name: String(info.name),
      made: Number(app?.createdAt ?? 0),
      status: String(app?.status),
    })),
    widgets: library.widgets.flatMap(({ id, active }) =>
      active?.manifest ? [{ id, name: active.manifest.name, sizes: active.manifest.sizes, data: [...active.manifest.data] }] : [],
    ),
    links: links.links.map(({ id, title }) => ({ id: `link:${id}`, name: title })),
    uploaded: isRecord(picture) && typeof picture.hash === 'string' ? picture.hash : undefined,
  };
}

const nameOf = (list: readonly Named[], id: string) => list.find((one) => one.id === id)?.name ?? id;

const tile = (state: State, desk: Desk, id: string): HomeTileView | undefined => {
  const { grid } = state.preferences.workspace;
  if (isCard(id)) return { id, name: cards[id].name, kind: 'card', size: grid?.small?.some((card) => card === id) ? 'medium' : 'large' };
  const placed = state.home.widgets.find(({ key }) => tileId(key) === id);
  if (!placed) return;
  const only = grid?.only?.[placed.key];
  return {
    id,
    name: nameOf(desk.widgets, placed.widget),
    kind: 'widget',
    size: placed.size,
    widget: placed.widget,
    ...(only !== undefined && { only }),
  };
};
/** What is on Home, in the order it is read. An arranged wide Home decides it, as on a desktop screen. */
export function homeIds({ preferences: { workspace }, home }: Pick<State, 'preferences' | 'home'>): string[] {
  const shown = workspace.order.filter((id) => !workspace.hidden.includes(id));
  const here = [...shown, ...home.widgets.map(({ key }) => tileId(key))];
  const saved = workspace.grid?.wide?.tiles.map(({ id }) => id) ?? home.order ?? [];
  const known = saved.filter((id) => here.includes(id));
  const order = [...known, ...here.filter((id) => !known.includes(id))];
  if (workspace.grid?.wide) return order;
  let next = 0;
  return order.map((id) => (isCard(id) ? (shown[next++] ?? id) : id));
}
export const homeView = (state: State, desk: Desk): HomeView => ({
  tiles: homeIds(state).flatMap((id) => tile(state, desk, id) ?? []),
  pinned: (state.preferences.workspace.pinnedApps ?? []).map((app) => ({ app, name: nameOf(desk.apps, app) })),
  allApps: state.preferences.workspace.showAllApps === true,
});

const opens = (mode: 'window' | 'tab', bounds?: WindowView['bounds']): Pick<WindowView, 'opens' | 'bounds'> => {
  if (mode === 'tab') return { opens: 'tab' };
  return isFull(bounds) ? { opens: 'maximized' } : { opens: 'window', ...(bounds && { bounds }) };
};
export const windowsView = ({ preferences: { appLaunch } }: State, desk: Desk): WindowView[] => [
  { app: null, name: 'All apps', opens: appLaunch.mode },
  ...Object.entries(appLaunch.apps)
    .filter(([, own]) => own.mode || own.bounds)
    .map(([app, own]) => ({
      app,
      name: nameOf(desk.apps, app),
      ...opens(appLaunch.mode === 'tab' ? 'tab' : (own.mode ?? 'window'), own.bounds),
    })),
];

export function wallpaperView({ preferences }: Pick<State, 'preferences'>): WallpaperView {
  const { appearance = {}, wallpaperPreset, wallpaper = '' } = preferences;
  const image = preferences.wallpaperMode === 'custom' ? appearance.wallpaperImage : null;
  return {
    picture:
      preferences.wallpaperMode !== 'custom'
        ? 'match-colours'
        : image
          ? 'uploaded'
          : (wallpaperPreset ?? oldPictures[wallpaper] ?? preferences.preset),
    ...(image && { image }),
    fit: appearance.wallpaperFit ?? 'cover',
    x: appearance.wallpaperX ?? 50,
    y: appearance.wallpaperY ?? 0,
    dim: appearance.wallpaperDim ?? 0,
    blur: appearance.wallpaperBlur ?? 0,
  };
}

export const barsView = ({ preferences: { toolbarOrder = [...toolbarActionIds], appearance = {} } }: State): BarsView => ({
  top: toolbarOrder.map((id) => ({ id, name: toolbarNames[id] ?? id })),
  bottom: appearance.dockSize === 'compact' ? 'corner' : 'bar',
  hides: appearance.dockAutoHide ? 'automatic' : appearance.dockCompactOnScroll === false ? 'never' : 'on scroll',
});

export type Icons = NonNullable<Workspace['desktopIcons']>;
const settled = ({ status }: { status: string }) => status !== 'installing' && status !== 'missing';
/** What the browser writes down when a classic theme is first used: from here on every new app gets an icon. */
export const firstIcons = ({ apps }: Desk): Icons => ({ since: Math.max(0, ...apps.filter(settled).map(({ made }) => made)) });
/** The icons of a classic desktop, first to last, and then what lies in its bin. */
export function iconsView({ preferences: { workspace } }: State, desk: Desk): IconView[] {
  if (!desk.classic) return [];
  const icons = workspace.desktopIcons ?? firstIcons(desk);
  const pinned = workspace.pinnedApps ?? [];
  const removed = (id: string, made?: number) => {
    const entry = icons.removed?.[id];
    return entry && (made === undefined || entry.made === undefined || entry.made === made) ? entry : undefined;
  };
  const apps = desk.apps.map((app) => ({ ...app, icon: `app:${app.id}` }));
  const known = [...apps, ...desk.links.map((link) => ({ ...link, icon: link.id, made: undefined }))];
  const view = ({ icon, name }: { icon: string; name: string }): IconView => {
    const place = icons.places?.[icon];
    return { id: icon, name, ...(place && { place: [place[0], place[1]] }) };
  };
  const here = apps.filter(({ icon, made }) => !removed(icon, made));
  const more = here
    .filter((app) => !pinned.includes(app.id) && (icons.added?.includes(app.icon) || (settled(app) && app.made > icons.since)))
    .sort((left, right) => left.made - right.made);
  return [
    ...pinned.flatMap((urn) => here.filter(({ id }) => id === urn)).map(view),
    ...more.map(view),
    ...desk.links.filter(({ id }) => !removed(id)).map(({ id, name }) => view({ icon: id, name })),
    ...known.flatMap((one) => {
      const entry = removed(one.icon, one.made);
      return entry && !entry.gone ? [{ id: one.icon, name: one.name, binned: true as const }] : [];
    }),
  ];
}

/** Only what differs. `screen` is the largest one a window was ever placed on, or a common one. */
export function lookChange(before: State, after: State, desk: Desk): LookChange {
  const places = [before, after].flatMap(({ preferences }) =>
    Object.values(preferences.appLaunch.apps).flatMap(({ bounds }) => (bounds && !isFull(bounds) ? [bounds] : [])),
  );
  const screen = screenOf(places);
  const change = <T>(view: (state: State, desk: Desk) => T) => {
    const [from, to] = [view(before, desk), view(after, desk)];
    return same(from, to) ? undefined : { before: from, after: to };
  };
  const windows = change(windowsView);
  const colours = change(colourState);
  const parts = {
    // A new name alone is nothing to look at.
    colours: colours && !same(colours.before.modes, colours.after.modes) && Object.keys(colours.after.modes).length ? colours : undefined,
    windows: windows && { ...windows, screen },
    wallpaper: change(wallpaperView),
    home: change(homeView),
    bars: change(barsView),
    icons: change(iconsView),
  };
  return Object.fromEntries(Object.entries(parts).filter(([, value]) => value));
}
export const screenOf = (places: readonly { x: number; y: number; width: number; height: number }[]) => ({
  width: Math.max(1920, ...places.map(({ x, width }) => x + width)),
  height: Math.max(1080, ...places.map(({ y, height }) => y + height)),
});

const names = (list: readonly { name: string }[]) => list.map(({ name }) => name).join(', ') || 'None';
const windowWords = (view?: WindowView) => {
  if (!view) return 'As all apps';
  if (view.opens === 'tab') return 'New tab';
  if (view.opens === 'maximized') return 'Full size';
  return view.bounds
    ? `Window of ${view.bounds.width} × ${view.bounds.height}, ${view.bounds.x} from the left and ${view.bounds.y} from the top`
    : 'Window';
};
const pictureWords = (picture: string) =>
  ({ 'match-colours': 'Matches the colours', uploaded: 'Your own picture' })[picture] ?? picture.replace(/^./, (letter) => letter.toUpperCase());
const iconWords = (icon?: IconView) =>
  icon ? (icon.binned ? 'In the Recycle Bin' : icon.place ? `Column ${icon.place[0]}, row ${icon.place[1]}` : 'On the desktop') : 'Not there';
const tileWords = (one?: HomeTileView) => (one ? `${sizeNames[one.size]}${one.only === undefined ? '' : `, only ${one.only}`}` : 'Not on Home');

/** What the browser does not draw anywhere, or what the other rows say already. */
const said = [
  'appLaunch',
  'preset',
  'mode',
  'colours',
  'appearance.themeColour',
  'appearance.accent',
  'appearance.wallpaperColours',
  'wallpaper',
  'wallpaperMode',
  'wallpaperPreset',
  'toolbarOrder',
  'workspace.order',
  'workspace.hidden',
  'workspace.grid',
  'workspace.pinnedApps',
  'workspace.showAllApps',
  'workspace.desktopIcons',
  'appearance.wallpaper',
  'appearance.dockSize',
  'appearance.dockAutoHide',
  'appearance.dockCompactOnScroll',
];
const plain = (value: unknown) =>
  value === undefined || value === null ? 'Standard' : typeof value === 'object' ? JSON.stringify(value) : String(value);

/** The same change in words, one row for each thing that ends up differently. */
export function lookRows(before: State, after: State, desk: Desk): Effect[] {
  const { colours, windows, wallpaper, home, bars, icons } = lookChange(before, after, desk);
  const rows: Effect[] = colourRows(before, after, desk, Boolean(colours));
  const add = (label: string, from: string, to: string, drawn = false) =>
    from !== to && rows.push({ label, value: `${from} → ${to}`, ...(drawn && { drawn }) });
  const each = <T>(from: readonly T[], to: readonly T[], key: (one: T) => string, show: (id: string, was?: T, is?: T) => void) => {
    for (const id of new Set([...from, ...to].map(key)))
      show(
        id,
        from.find((one) => key(one) === id),
        to.find((one) => key(one) === id),
      );
  };
  if (windows)
    each(
      windows.before,
      windows.after,
      (one) => one.app ?? '',
      (_id, was, is) => add(`${(is ?? was)?.name} open`, windowWords(was), windowWords(is), Boolean(drawnWindow(windows))),
    );
  if (wallpaper) {
    const { before: was, after: is } = wallpaper;
    if (was.picture === is.picture && was.image !== is.image) rows.push({ label: 'Wallpaper', value: 'Another picture of yours', drawn: true });
    add('Wallpaper', pictureWords(was.picture), pictureWords(is.picture), true);
    add('Wallpaper fit', was.fit === 'cover' ? 'Fills the screen' : 'Shows all of it', is.fit === 'cover' ? 'Fills the screen' : 'Shows all of it');
    add('Wallpaper position', `${was.x}% across, ${was.y}% down`, `${is.x}% across, ${is.y}% down`);
    add('Wallpaper dimming', `${was.dim}%`, `${is.dim}%`);
    add('Wallpaper blur', `${was.blur} px`, `${is.blur} px`);
  }
  if (home) {
    const { before: was, after: is } = home;
    each(
      was.tiles,
      is.tiles,
      ({ id }) => id,
      (_id, from, to) => add(`${(to ?? from)?.name} on Home`, tileWords(from), tileWords(to)),
    );
    add('Home, first to last', names(was.tiles), names(is.tiles));
    add('Apps on Home', names(was.pinned), names(is.pinned));
    add('Home shows all apps', was.allApps ? 'Yes' : 'No', is.allApps ? 'Yes' : 'No');
  }
  if (bars) {
    const { before: was, after: is } = bars;
    add('Top bar, first to last', names(was.top), names(is.top));
    const style = { bar: 'Bar', corner: 'Corner button' };
    add('Bottom bar', style[was.bottom], style[is.bottom]);
    const hides = { 'on scroll': 'Becomes small on scrolling', never: 'Always open', automatic: 'Hides by itself' };
    add('Bottom bar while you work', hides[was.hides], hides[is.hides]);
  }
  if (icons)
    each(
      icons.before,
      icons.after,
      ({ id }) => id,
      (_id, was, is) => add(`Icon of ${(is ?? was)?.name}`, iconWords(was), iconWords(is)),
    );
  for (const { path, before: was, after: is } of changedValues(before.preferences, after.preferences)) {
    const name = path.join('.');
    if (!said.some((known) => name === known || name.startsWith(`${known}.`) || (known === 'appearance.wallpaper' && name.startsWith(known))))
      add(name, plain(was), plain(is));
  }
  return rows;
}

/** What another theme decides is known only when it shows, so nothing is held back then. */
const decidedFor = (next: LookState, desk: Desk) => (same(next.theme, desk.theme) ? desk.decided : []);
/** Refuses what the server would refuse, before anybody is asked. */
export function checkedState(next: State, desk: Desk): State {
  const { colours, ...rest } = next.preferences;
  const preferences = checkedDesktop({ ...rest, ...(colours?.presets.length && { colours }) }) as Preferences;
  const decided = decidedFor(next, desk);
  if (!same(withSaved(preferences, desk.preferences, decided), preferences))
    throw new ToolError(
      'The current theme decides this itself, so nothing was changed. Choose another theme or the Orbis look with choose_look first.',
    );
  return { ...next, preferences };
}

export const undoHint = 'To put it back, call the tool in `undo` of the result.';

const homeBack = type({
  keys: 'string[]',
  'put?': type('object').as<WidgetPlacement>().array(),
  'remove?': 'string[]',
  'order?': 'string[]',
}).onUndeclaredKey('reject');
const backSchema = type({ 'preferences?': 'object', 'clear?': 'string[][]', 'home?': homeBack, 'look?': 'object' });

/** Everything the interface could save, as a call that takes back what `now` has over `before`. */
function undoOf(before: State, now: State) {
  const values = changedValues(before.preferences, now.preferences).filter(({ path }) => path[0] !== 'colours');
  const look = undoOfLook(before, now);
  const cleared = values.filter((value) => value.before === undefined).map(({ path }) => path);
  const kept = values.filter((value) => value.before !== undefined).map(({ path, before: value }) => ({ path, value }));
  const [was, is] = [before.home.widgets, now.home.widgets];
  const put = was.filter((one) => !is.some((other) => same(one, other)));
  const remove = is.filter(({ key }) => !was.some((one) => one.key === key)).map(({ key }) => key);
  return {
    tool: 'save_desktop_preferences',
    arguments: {
      undo: true,
      ...(kept.length && { preferences: atPaths(kept) }),
      ...(cleared.length && { clear: cleared }),
      ...(look && { look }),
      ...(!same(before.home, now.home) && {
        home: {
          keys: was.map(({ key }) => key),
          ...(put.length && { put }),
          ...(remove.length && { remove }),
          ...(before.home.order && { order: before.home.order }),
        },
      }),
    },
  };
}
/** Widgets that somebody placed since then stay, behind the others. */
function placedBack({ widgets }: WidgetPlaceContent, { keys, put = [], remove = [], order }: typeof homeBack.infer): WidgetPlaceContent {
  const here = [...widgets.filter(({ key }) => !remove.includes(key) && !put.some((one) => one.key === key)), ...put];
  const at = ({ key }: { key: string }) => (keys.includes(key) ? keys.indexOf(key) : keys.length);
  return { widgets: here.sort((left, right) => at(left) - at(right)), ...(order && { order }) };
}

/** What save_desktop_preferences was sent, over what is saved. */
const partNames: [RegExp, string][] = [
  [/^(?:appearance\.)?wallpaper/, 'wallpaper'],
  [/^appearance\.dock/, 'bars'],
  [/^toolbarOrder/, 'top bar'],
  [/^mode$/, 'light or dark'],
  [/^density$/, 'spacing'],
];
const partName = (path: readonly PropertyKey[]) => partNames.find(([known]) => known.test(path.join('.')))?.[1] ?? path.join('.');

export async function sentDesk(api: AgentApi, desk: Desk, input: Record<string, unknown>): Promise<{ next: State; note?: string | undefined }> {
  if (JSON.stringify(input).includes(HIDDEN)) throw new ToolError('Do not send hidden values back to Orbis.');
  if (input.undo !== true) {
    if (['home', 'clear', 'look'].some((key) => input[key] !== undefined))
      throw new ToolError('home, clear and look belong to an undo. Change Home with change_home and the colours with choose_look or change_colours.');
    if (input.revision !== desk.revision) throw new ToolError('The desktop changed. Read get_desktop_preferences again and send its new revision.');
    if (!isRecord(input.preferences)) throw new ToolError('Send what changes in preferences.');
  }
  const {
    preferences: sent = {},
    clear = [],
    home,
    look,
  } = validate(
    backSchema,
    Object.fromEntries(['preferences', 'clear', 'home', 'look'].flatMap((key) => (input[key] === undefined ? [] : [[key, input[key]]]))),
    'Send the arguments of `undo` exactly as the result had them.',
  ) as { preferences?: Record<string, unknown>; clear?: string[][]; home?: typeof homeBack.infer; look?: object };
  const { preset } = sent;
  if (input.undo !== true && preset !== undefined && desk.decided.includes('palette'))
    throw new ToolError('The theme in use brings its own colours. choose_look with the name of the preset switches to it.');
  const back = await withLookBack(api, desk, look);
  const isReadSentBack = preset === desk.preferences.preset && Object.keys(desk.preferences).every((key) => key === 'colours' || key in sent);
  const start =
    input.undo !== true && !isReadSentBack && colourPresets.some((one) => one === preset)
      ? { ...desk.preferences, ...choosePreset(desk.preferences, preset as ColourPreset) }
      : desk.preferences;
  const preferences = desktopChanges(sent, start, decidedFor(back, desk), clear) as Preferences;
  if (back.colours) preferences.colours = back.colours;
  const ignored = changedValues(withChanges(sent, start), preferences).filter(
    ({ path }) => path[0] !== 'colours' && !clear.some((one) => one.every((key, index) => path[index] === key)),
  );
  const parts = [...new Set(ignored.map(({ path }) => partName(path)))].join(', ');
  if (parts && same(preferences, desk.preferences) && input.undo !== true)
    throw new ToolError(`The current theme decides this itself: ${parts}. Nothing can change until choose_look puts on another look.`);
  const notes = [parts && `The current theme decides this itself, so it stays: ${parts}.`, back.note].filter(Boolean);
  return {
    next: { theme: back.theme, recolour: back.recolour, preferences, home: home ? placedBack(desk.home, home) : desk.home },
    ...(notes.length && { note: notes.join(' ') }),
  };
}

/** The runner keeps 4000 characters of an answer, and an undo that is cut off is worthless. */
const maximumAnswer = 3800;
const maximumUndo = 3000;

/** Saves it the way the interface does, reads it again and answers with what is there now. */
export async function saveDesk(api: AgentApi, desk: Desk, next: State, note?: string) {
  const wanted = checkedState(next, desk);
  const asked = changedValues(stateOf(desk), stateOf(wanted));
  const saveHome = (content: WidgetPlaceContent, revision: string) =>
    api.put('/widgets/places/home', {}, content, { 'if-match': revision }) as Promise<{ revision: string }>;
  const hasPresets = Boolean(desk.preferences.colours || wanted.preferences.colours);
  const savePreferences = ({ colours = noOwnColours, ...preferences }: Preferences, selection: Preferences, loaded?: Preferences) =>
    api.put(
      '/desktop-preferences',
      {},
      { ...preferences, ...(hasPresets && { colours }) },
      {
        'x-orbis-reset-generation': String(desk.generation),
        'x-orbis-unsplash-selection': String(selection.appearance?.wallpaperUnsplash ?? 'none'),
        // Somebody can save something between reading this and now.
        ...(loaded && { 'if-match': revisionOf(loaded) }),
      },
    );
  // A look is kept in several places. One half of a change would be worse than none.
  const back: (() => Promise<unknown>)[] = [];
  try {
    await saveThemeColours(api, desk, wanted, back);
    if (!same(wanted.home, desk.home)) {
      const { revision } = await saveHome(wanted.home, desk.homeRevision);
      back.push(() => saveHome(desk.home, revision));
    }
    const isElsewhere = back.length > 0 || !same(wanted.theme, desk.theme);
    if (!isElsewhere || !same(wanted.preferences, desk.preferences)) {
      await savePreferences(wanted.preferences, desk.preferences, desk.preferences);
      back.push(() => savePreferences(desk.preferences, wanted.preferences));
    }
    await saveWornTheme(api, desk, wanted);
  } catch (error) {
    for (const step of back.reverse()) await step().catch(() => undefined);
    throw error;
  }
  let now: Desk | undefined;
  const { verified, changed, message } = await readBack(
    atPaths(asked.map(({ path, after }) => ({ path, value: after }))),
    stateOf(desk),
    async () => {
      now = await readDesk(api);
      await learnCopies(api, now, now, Object.keys(wanted.recolour));
      return stateOf(now);
    },
  );
  if (!now) return { verified, message };
  const undo = changed ? undoOf(desk, now) : undefined;
  const fits = undo && JSON.stringify(undo).length <= maximumUndo;
  const notes = [note, undo && !fits && 'Too much changed at once for an undo. To go back, change it again.'].filter(Boolean).join(' ');
  const answer = {
    verified,
    changed,
    ...(verified && !changed ? { message: 'It was already like this. It was saved again, and open browsers show it anew.' } : message && { message }),
    now: lookRows(desk, now, desk).map(({ label, value }) => `${label}: ${value.split(' → ').at(-1)}`),
    ...(fits && { undo }),
    ...(notes && { note: notes }),
  };
  while (answer.now.length > 1 && JSON.stringify(answer).length > maximumAnswer) answer.now.pop();
  return answer;
}
