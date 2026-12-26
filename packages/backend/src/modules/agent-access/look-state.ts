import { colourPresetLabels, type PaletteMode } from '@runtipi/common/schemas/colour-palette';
import {
  isOwnColours,
  type OwnPreset,
  paletteKeys,
  paletteLabels,
  shownColours,
  shownPalettes,
  shownPreset,
} from '@runtipi/common/schemas/colour-presets';
import type { ColoursView, WallpaperPhoto } from '@runtipi/common/schemas/look-change';
import { modeOfSurface } from '@runtipi/common/schemas/theme/decides';
import { pictureFor } from '@runtipi/common/schemas/theme/pictures';
import { isThemeCopy, type Palettes } from '@runtipi/common/schemas/theme/recolour';
import { revisionOf } from '@/common/revision';
import { randomUUID } from 'node:crypto';
import { isRecord, sameJson, SHA256, UUID_V4 } from '@/common/values';
import { type } from 'arktype';
import type { ThemeColours } from '../themes/theme-copies.service';
import type { AgentApi } from './agent-api';
import type { Effect } from './agent-effects';
import { ToolError } from './agent-input';
import type { Preferences } from './desk';
import { validate } from './tool-fields';

export type WornTheme = { theme: string | null; scheme: string | null; mode: 'light' | 'dark' | 'system' | null };
/** Which theme shows, and the colours of the copies that this change is about. */
export type LookState = {
  theme: WornTheme;
  recolour: Record<string, Palettes>;
  photo?: WallpaperPhoto;
  removeCopy?: CopyReceipt;
  /** Made first, from the theme and the scheme it names. */
  copy?: { id: string; name: string; from: string; scheme: string | null; image?: string };
};
export type DeskTheme = { id: string; name: string; digest: string; schemes: { id: string; name: string }[]; isCopy: boolean; problem?: string };
export type LookDesk = { themes: DeskTheme[]; themeColours: Record<string, ThemeColours> };
type Seen = LookState & { preferences: Preferences };

const keyOf = (id: string, scheme: string | null) => `${id}|${scheme ?? ''}`;
export async function learnColours(api: AgentApi, desk: LookDesk, { theme: id, scheme }: Pick<WornTheme, 'theme' | 'scheme'>) {
  if (id === null) return;
  const key = keyOf(id, scheme);
  desk.themeColours[key] ??= (await api.get('/themes/:id/colours', { id }, { ...(scheme && { scheme }) })) as ThemeColours;
  return desk.themeColours[key];
}

export async function readLookState(api: AgentApi): Promise<LookState & LookDesk> {
  const [mine, list] = await Promise.all([
    api.get('/themes/mine').catch(() => null),
    (
      api.get('/themes') as Promise<{ themes: (DeskTheme & { source: string; look: unknown; problem: string | null; withdrawn: string | null })[] }>
    ).catch(() => ({ themes: [] })),
  ]);
  const { theme = null, scheme = null, mode = null } = (isRecord(mine) ? mine : {}) as Partial<WornTheme>;
  const found: LookState & LookDesk = {
    theme: { theme, scheme, mode },
    recolour: {},
    themes: list.themes.map(({ id, name, digest, schemes, source, look, problem, withdrawn }) => ({
      id,
      name,
      digest,
      schemes,
      isCopy: isThemeCopy({ id, source }),
      ...(!look && { problem: problem ?? withdrawn ?? 'It cannot be read.' }),
    })),
    themeColours: {},
  };
  const colours = await learnColours(api, found, found.theme).catch(() => undefined);
  if (theme !== null && colours?.isCopy) found.recolour[theme] = colours.palettes;
  return found;
}

/** The colours of copies that are not in use, so that a step about them can be taken back too. */
export async function learnCopies(api: AgentApi, state: LookState, desk: LookDesk, ids: Iterable<string>) {
  const gone: string[] = [];
  for (const id of new Set(ids)) {
    if (state.recolour[id]) continue;
    const colours = await learnColours(api, desk, { theme: id, scheme: null }).catch(() => undefined);
    if (colours?.isCopy) state.recolour[id] = colours.palettes;
    else gone.push(id);
  }
  return gone;
}

const infoOf = ({ theme, copy }: LookState, desk: LookDesk) => {
  if (theme.theme === null) return;
  return copy?.id === theme.theme ? desk.themeColours[keyOf(copy.from, copy.scheme)] : desk.themeColours[keyOf(theme.theme, theme.scheme)];
};
/** What is really on the screen, in words. */
export function lookName(state: Seen, desk: LookDesk): string {
  const { theme, copy, preferences } = state;
  if (theme.theme === null) return shownColours(preferences);
  const known = desk.themes.find(({ id }) => id === theme.theme);
  const name = copy?.id === theme.theme ? copy.name : (known?.name ?? theme.theme);
  const scheme = theme.scheme && (known?.schemes.find(({ id }) => id === theme.scheme)?.name ?? theme.scheme);
  const colours = infoOf(state, desk);
  return [name, ...(scheme ? [scheme] : []), ...(colours && !colours.hasColours ? [`with ${shownColours(preferences)}`] : [])].join(', ');
}
export function colourState(state: Seen, desk: LookDesk): ColoursView {
  const name = (state.theme.theme === null && shownPreset(state.preferences)?.name) || lookName(state, desk);
  const { theme } = state.theme;
  const info = infoOf(state, desk);
  if (theme === null || (info && !info.hasColours && !(state.copy && state.recolour[theme]))) {
    return { name, ...(theme !== null && { theme }), modes: shownPalettes(state.preferences) };
  }
  const palettes = state.recolour[theme] ?? info?.palettes;
  if (!palettes) return { name, theme, modes: {} };
  const { own = '', all = [] } = info?.wallpapers ?? {};
  const chosen = info && pictureFor(all, own, info.usual.light, palettes.light);
  const picture = all.find(({ wallpaper }) => wallpaper === chosen);
  const wallpaper = state.photo
    ? { wallpaper: { name: state.photo.title, url: `/api/desktop-preferences/wallpaper?version=${state.photo.image}` } }
    : picture && { wallpaper: { name: picture.name, ...(picture.url && { url: picture.url }) } };
  if (info?.modes.length !== 1) return { name, theme, modes: palettes, ...wallpaper };
  // Its colours decide by themselves whether it is a light or a dark one.
  const mode = modeOfSurface(palettes.light.surface);
  return { name, theme, modes: { [mode]: palettes[mode] }, ...wallpaper };
}

const modeWords = ({ theme, preferences }: Seen) =>
  ({ light: 'Light', dark: 'Dark', system: 'As the device' })[theme.mode ?? preferences.mode ?? 'system'];
/** One row for the look, then one for each colour that ends up differently. */
export function colourRows(before: Seen, after: Seen, desk: LookDesk, drawn: boolean): Effect[] {
  const [was, is] = [colourState(before, desk), colourState(after, desk)];
  const rows: Effect[] = [];
  const add = (label: string, from: string, to: string, isDrawn = false) =>
    from !== to && rows.push({ label, value: `${from} → ${to}`, ...(isDrawn && { drawn: true }) });
  // A new copy of a theme is worth a word. For a preset the title says it.
  const isPainted =
    drawn && was.theme === is.theme && (['light', 'dark'] as const).some((mode) => is.modes[mode] && !sameJson(was.modes[mode], is.modes[mode]));
  add('Look', was.name, is.name, isPainted);
  const [wasOnly, isOnly] = [was, is].map(
    ({ modes: { light, dark } }) => (light && dark ? undefined : light ? 'light' : 'dark') as PaletteMode | undefined,
  );
  const turns = wasOnly && isOnly && wasOnly !== isOnly;
  if (turns) add('Light and dark', wasOnly === 'light' ? 'Light' : 'Dark', isOnly === 'light' ? 'Light' : 'Dark');
  else add('Light and dark', modeWords(before), modeWords(after));
  for (const mode of ['light', 'dark'] as const) {
    const [from, to] = [was.modes[turns ? wasOnly : mode], is.modes[mode]];
    if (from && to) for (const key of paletteKeys) add(`${paletteLabels[key]}, ${mode}`, from[key], to[key], drawn);
  }
  if (was.wallpaper && is.wallpaper) add('Wallpaper', was.wallpaper.name, is.wallpaper.name);
  const own = ({ preferences }: Seen) => preferences.colours?.presets ?? [];
  const names = (state: Seen) =>
    own(state)
      .map((preset) => preset.name)
      .join(', ') || 'None';
  const added = own(after).filter(({ id }) => !own(before).some((one) => one.id === id));
  const isNewOnly = own(after).length === own(before).length + 1 && added[0]?.id === after.preferences.colours?.chosen;
  add('Own presets', names(before), names(after), isPainted && isNewOnly);
  for (const preset of own(after)) {
    const old = own(before).find(({ id }) => id === preset.id);
    const isShown = after.preferences.colours?.chosen === preset.id;
    if (old && !isShown && (['light', 'dark'] as const).some((mode) => paletteKeys.some((key) => old[mode][key] !== preset[mode][key])))
      rows.push({ label: `Colours of ${preset.name}`, value: 'Changed' });
  }
  for (const [id, colours] of Object.entries(after.recolour))
    if (id !== after.theme.theme && before.recolour[id] && !sameJson(before.recolour[id], colours))
      rows.push({ label: `Colours of ${desk.themes.find((one) => one.id === id)?.name ?? id}`, value: 'Changed' });
  return rows;
}

/** Saves what themes keep, only over what was looked at. `back` gets how each part is taken back when a later one fails. */
export async function saveThemeColours(api: AgentApi, desk: LookState & LookDesk, next: LookState, back: (() => Promise<unknown>)[]) {
  const undoCopy = randomUUID();
  const digests = new Map(desk.themes.map(({ id, digest }) => [id, digest]));
  const paint = async (id: string, colours: Palettes) => {
    const { digest } = (await api.put('/themes/:id/colours', { id }, { colours, digest: digests.get(id) })) as ThemeColours;
    digests.set(id, digest);
  };
  if (next.copy) {
    const { from, id, scheme, name, image } = next.copy;
    const { digest } = (await api.post(
      '/themes/:id/copy',
      { id: from },
      { scheme, as: id, name, undoCopy, digest: digests.get(from), ...(image && { image }) },
    )) as { digest: string };
    digests.set(id, digest);
    back.push(() => api.remove('/themes/:id', { id }, { digest: digests.get(id), undoCopy }));
  }
  for (const [id, colours] of Object.entries(next.recolour)) {
    const before = desk.recolour[id];
    if (sameJson(before, colours)) continue;
    await paint(id, colours);
    if (before) back.push(() => paint(id, before));
  }
  const digest = next.copy && digests.get(next.copy.id);
  return next.copy && digest ? { id: next.copy.id, digest, undoCopy } : undefined;
}
export async function saveWornTheme(api: AgentApi, desk: LookState, next: LookState) {
  if (!sameJson(desk.theme, next.theme)) await api.put('/themes/mine', {}, next.theme);
}

/** What belongs together when a look is chosen. A later choice of any of it is a newer look. */
const selectionOf = ({ theme, preferences: { preset, appearance = {}, colours } }: Seen) => ({
  theme,
  preset,
  chosen: colours?.chosen ?? null,
  themeColour: appearance.themeColour ?? null,
  accent: appearance.accent ?? null,
  wallpaperColours: appearance.wallpaperColours ?? false,
});
type Selection = ReturnType<typeof selectionOf>;
export const selectionPaths = [['preset'], ...['themeColour', 'accent', 'wallpaperColours'].map((key) => ['appearance', key])];
const presetsOf = ({ preferences }: Seen) => preferences.colours?.presets ?? [];
/** The versions of what a look is made of, so that an approval counts only for what the person saw. */
export function lookSeen(before: Seen & LookDesk, after: Seen) {
  const { theme, chosen } = selectionOf(after);
  const themes = [before.theme.theme, theme.theme, after.copy?.from, ...Object.keys(after.recolour)];
  return revisionOf([
    presetsOf(before).filter(
      (preset) =>
        preset.id === chosen ||
        !sameJson(
          preset,
          presetsOf(after).find(({ id }) => id === preset.id),
        ),
    ),
    before.themes.filter(({ id }) => themes.includes(id)).map(({ id, digest }) => [id, digest]),
  ]);
}

const receipt = type({ id: 'string', digest: SHA256, undoCopy: UUID_V4 }).onUndeclaredKey('reject');
type CopyReceipt = typeof receipt.infer;
/** Lists with ids, because a name such as "Secret Garden" would hide what it is the key of. `after` is the revision that is ours to replace. */
type LookBack = {
  copy?: CopyReceipt;
  selection?: { before: Selection; own?: OwnPreset; name?: string; digest?: string; after: string };
  presets?: { id: string; before?: OwnPreset; after?: string }[];
  themes?: { id: string; name: string; before: Palettes; after: string }[];
};
const lookBackSchema = type({
  'copy?': receipt,
  'selection?': {
    before: type('object').as<Selection>(),
    'own?': type('object').as<OwnPreset>(),
    'name?': 'string',
    'digest?': 'string',
    after: 'string',
  },
  'presets?': type({ id: 'string', 'before?': type('object').as<OwnPreset>(), 'after?': 'string' }).array(),
  'themes?': type({ id: 'string', name: 'string', before: type('object').as<Palettes>(), after: 'string' }).array(),
}).onUndeclaredKey('reject');
export function undoLook(before: Seen & LookDesk, now: Seen, copy?: CopyReceipt): LookBack | undefined {
  const [was, is] = [selectionOf(before), selectionOf(now)];
  const worn = before.themes.find(({ id }) => id === was.theme.theme);
  const own = presetsOf(before).find(({ id }) => id === was.chosen);
  const ids = new Set([...presetsOf(before), ...presetsOf(now)].map(({ id }) => id));
  const presets = [...ids].flatMap((id) => {
    const [from, to] = [before, now].map((state) => presetsOf(state).find((preset) => preset.id === id));
    return sameJson(from, to) ? [] : [{ id, ...(from && { before: from }), ...(to && { after: revisionOf(to) }) }];
  });
  const themes = Object.entries(before.recolour).flatMap(([id, from]) =>
    sameJson(from, now.recolour[id])
      ? []
      : [{ id, name: before.themes.find((theme) => theme.id === id)?.name ?? id, before: from, after: revisionOf(now.recolour[id]) }],
  );
  const back: LookBack = {
    ...(copy && { copy }),
    ...(!sameJson(was, is) && {
      selection: { before: was, ...(own && { own }), ...(worn && { name: worn.name, digest: worn.digest }), after: revisionOf(is) },
    }),
    ...(presets.length && { presets }),
    ...(themes.length && { themes }),
  };
  return Object.keys(back).length ? back : undefined;
}

function isGone(name: string, id: string, desk: Seen & LookDesk, preset: Selection['preset'], own?: OwnPreset) {
  const family = id.replace(/-copy(?:-\d+)?$/, '');
  const near = desk.themes.find((one) => one.id !== desk.theme.theme && !one.problem && one.id.replace(/-copy(?:-\d+)?$/, '') === family);
  return new ToolError(
    `${name} is not installed any more or cannot be used, so this cannot be taken back. Nothing was changed. The nearest look is ${near?.name ?? own?.name ?? colourPresetLabels[preset]}: offer it, and use choose_look when the person agrees.`,
  );
}
/** Takes back what is still as the assistant left it. What somebody changed since then stays. */
export async function lookBack(api: AgentApi, desk: Seen & LookDesk, sent: unknown) {
  const {
    selection,
    copy,
    presets = [],
    themes = [],
  } = validate(lookBackSchema, sent ?? {}, 'Send the arguments of `undo` exactly as the result had them.') as LookBack;
  const now = selectionOf(desk);
  const notes: string[] = [];
  let conflict = false;
  let wanted = now;
  const kept = new Map(presetsOf(desk).map((preset) => [preset.id, preset]));
  if (selection && revisionOf(now) !== selection.after) {
    if (!sameJson(now, selection.before)) notes.push('A newer look was chosen since then, so it stays.');
  } else if (selection) {
    const { before, own, name = before.theme.theme ?? '', digest } = selection;
    const theme = desk.themes.find(({ id }) => id === before.theme.theme);
    if (before.theme.theme !== null) {
      if (!theme || theme.problem) throw isGone(name, before.theme.theme, desk, before.preset, own);
      if (theme.digest !== digest) notes.push(`${theme.name} was changed since then, so it does not look exactly as before.`);
    }
    if (own && !kept.has(own.id)) {
      kept.set(own.id, own);
      notes.push(`The preset ${own.name} had been deleted, so it is back too.`);
    }
    wanted = before;
  }
  for (const { id, before, after } of presets) {
    const here = kept.get(id);
    if (sameJson(here, before)) continue;
    if ((here && revisionOf(here)) !== after) conflict = true;
    else if (before) kept.set(id, before);
    else if (here && id === wanted.chosen) notes.push(`The preset ${here.name} is in use, so it stays.`);
    else kept.delete(id);
  }
  await learnCopies(
    api,
    desk,
    desk,
    themes.map(({ id }) => id),
  );
  const recolour = { ...desk.recolour };
  for (const { id, name, before, after } of themes) {
    const here = recolour[id];
    if (!here) throw isGone(name, id, desk, now.preset);
    if (sameJson(here, before)) continue;
    if (revisionOf(here) === after) recolour[id] = before;
    else conflict = true;
  }
  const colours = { chosen: wanted.chosen !== null && kept.has(wanted.chosen) ? wanted.chosen : null, presets: [...kept.values()] };
  if (!isOwnColours(colours))
    throw new ToolError('These presets cannot be put back beside the ones of now. Delete or rename one first, see get_look.');
  const { theme, preset, themeColour, accent, wallpaperColours } = wanted;
  const wear = (preferences: Preferences): Preferences => ({
    ...preferences,
    preset,
    ...((colours.presets.length || preferences.colours) && { colours }),
    appearance: { ...preferences.appearance, themeColour, accent, wallpaperColours } as Preferences['appearance'],
  });
  const made = copy && desk.themes.find((one) => one.id === copy.id && one.isCopy && one.digest === copy.digest);
  const removeCopy = made && made.id !== theme.theme ? copy : undefined;
  if (removeCopy && made) notes.push(`Remove ${made.name} if nobody has used it since.`);
  return { theme, recolour, wear, conflict, notes, ...(removeCopy && { removeCopy }) };
}
