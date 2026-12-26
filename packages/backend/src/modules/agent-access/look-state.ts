import type { Palette, PaletteMode } from '@runtipi/common/schemas/colour-palette';
import {
  isOwnColours,
  noOwnColours,
  type OwnColours,
  type OwnPreset,
  paletteKeys,
  paletteLabels,
  shownColours,
  shownPalettes,
  shownPreset,
} from '@runtipi/common/schemas/colour-presets';
import type { ColoursView } from '@runtipi/common/schemas/look-change';
import { isThemeCopy } from '@runtipi/common/schemas/theme/recolour';
import { isRecord, sameJson } from '@/common/values';
import { type } from 'arktype';
import type { ThemeColours } from '../themes/theme-copies.service';
import type { AgentApi } from './agent-api';
import type { Effect } from './agent-effects';
import { ToolError } from './agent-input';
import type { Preferences } from './desk';
import { validate } from './tool-fields';

export type WornTheme = { theme: string | null; scheme: string | null; mode: 'light' | 'dark' | 'system' | null };
type Painted = Partial<Record<PaletteMode, Palette>>;
/** Which theme shows, and the colours of the copies that this change is about. */
export type LookState = {
  theme: WornTheme;
  recolour: Record<string, Painted>;
  /** Made first, from the theme and the scheme it names. */
  copy?: { id: string; name: string; from: string; scheme: string | null };
};
export type DeskTheme = { id: string; name: string; schemes: { id: string; name: string }[]; isCopy: boolean; problem?: string };
export type LookDesk = { themes: DeskTheme[]; themeColours: Record<string, ThemeColours> };
type Seen = LookState & { preferences: Preferences };

const keyOf = (id: string, scheme: string | null) => `${id}|${scheme ?? ''}`;
export async function learnColours(api: AgentApi, desk: LookDesk, { theme: id, scheme }: Pick<WornTheme, 'theme' | 'scheme'>) {
  if (id === null) return;
  const key = keyOf(id, scheme);
  desk.themeColours[key] ??= (await api.get('/themes/:id/colours', { id }, { ...(scheme && { scheme }) })) as ThemeColours;
  return desk.themeColours[key];
}
const painted = ({ modes, palettes }: ThemeColours): Painted => Object.fromEntries(modes.map((mode) => [mode, palettes[mode]]));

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
    themes: list.themes.map(({ id, name, schemes, source, look, problem, withdrawn }) => ({
      id,
      name,
      schemes,
      isCopy: isThemeCopy({ id, source }),
      ...(!look && { problem: problem ?? withdrawn ?? 'It cannot be read.' }),
    })),
    themeColours: {},
  };
  const colours = await learnColours(api, found, found.theme).catch(() => undefined);
  if (theme !== null && colours?.isCopy) found.recolour[theme] = painted(colours);
  return found;
}

/** The colours of copies that are not in use, so that a step about them can be taken back too. */
export async function learnCopies(api: AgentApi, state: LookState, desk: LookDesk, ids: Iterable<string>) {
  const gone: string[] = [];
  for (const id of new Set(ids)) {
    if (state.recolour[id]) continue;
    const colours = await learnColours(api, desk, { theme: id, scheme: null }).catch(() => undefined);
    if (colours?.isCopy) state.recolour[id] = painted(colours);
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
  if (theme === null || (info && !info.hasColours)) {
    const { light, dark } = shownPalettes(state.preferences);
    return { name, ...(theme !== null && { theme }), modes: { light, dark } };
  }
  return { name, theme, modes: state.recolour[theme] ?? (info ? painted(info) : {}) };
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
  add('Light and dark', modeWords(before), modeWords(after));
  for (const mode of ['light', 'dark'] as const) {
    const [from, to] = [was.modes[mode], is.modes[mode]];
    if (from && to) for (const key of paletteKeys) add(`${paletteLabels[key]}, ${mode}`, from[key], to[key], drawn);
  }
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

const alike = sameJson;
/** Saves what themes keep. `back` gets how each part is taken back when a later one fails. */
export async function saveThemeColours(api: AgentApi, desk: LookState, next: LookState, back: (() => Promise<unknown>)[]) {
  if (next.copy) {
    const { from, id, scheme } = next.copy;
    const made = await api.post('/themes/:id/copy', { id: from }, { scheme });
    if (!isRecord(made) || made.id !== id) throw new ToolError('Your themes changed meanwhile. Read get_look and ask for it again.');
    back.push(() => api.remove('/themes/:id', { id }));
  }
  for (const [id, colours] of Object.entries(next.recolour)) {
    const before = desk.recolour[id];
    if (alike(before, colours)) continue;
    await api.put('/themes/:id/colours', { id }, { colours });
    if (before) back.push(() => api.put('/themes/:id/colours', { id }, { colours: before }));
  }
}
export async function saveWornTheme(api: AgentApi, desk: LookState, next: LookState) {
  if (!alike(desk.theme, next.theme)) await api.put('/themes/mine', {}, next.theme);
}

type LookBack = { theme?: WornTheme; colours?: { chosen: string | null; put: OwnPreset[]; remove: string[] }; themes?: Record<string, Painted> };
/** Only what differs, so that presets made later stay when this is put back. */
export function undoOfLook(before: Seen, now: Seen): LookBack | undefined {
  const [was, is] = [before, now].map(({ preferences }) => preferences.colours ?? noOwnColours) as [OwnColours, OwnColours];
  const put = was.presets.filter((preset) => !is.presets.some((one) => sameJson(one, preset)));
  const remove = is.presets.filter(({ id }) => !was.presets.some((one) => one.id === id)).map(({ id }) => id);
  const themes = Object.entries(before.recolour).filter(([id, colours]) => now.recolour[id] && !alike(now.recolour[id], colours));
  const look: LookBack = {
    ...(!alike(before.theme, now.theme) && { theme: before.theme }),
    ...((put.length || remove.length || was.chosen !== is.chosen) && { colours: { chosen: was.chosen, put, remove } }),
    ...(themes.length && { themes: Object.fromEntries(themes) }),
  };
  return Object.keys(look).length ? look : undefined;
}
const lookBackSchema = type({
  'theme?': { theme: 'string | null', scheme: 'string | null', mode: "'light' | 'dark' | 'system' | null" },
  'colours?': { chosen: 'string | null', put: type('object').as<OwnPreset>().array(), remove: 'string[]' },
  'themes?': type('Record<string, object>').as<Record<string, Painted>>(),
}).onUndeclaredKey('reject');
export async function withLookBack(
  api: AgentApi,
  desk: Seen & LookDesk,
  sent: unknown,
): Promise<Pick<LookState, 'theme' | 'recolour'> & { colours?: OwnColours; note?: string }> {
  const next: Pick<LookState, 'theme' | 'recolour'> = { theme: desk.theme, recolour: { ...desk.recolour } };
  if (sent === undefined) return next;
  const look = validate(lookBackSchema, sent, 'Send the arguments of `undo` exactly as the result had them.') as LookBack;
  const notes: string[] = [];
  const { theme } = look;
  if (theme) {
    const found = desk.themes.find(({ id }) => id === theme.theme);
    if (theme.theme === null || (found && !found.problem)) next.theme = theme;
    else notes.push(`The theme ${found?.name ?? theme.theme} cannot be used any more, so the look of now stays. choose_look has other ones.`);
  }
  const themes = look.themes ?? {};
  const gone = await learnCopies(api, next, desk, Object.keys(themes));
  if (gone.length) notes.push(`${gone.join(', ')} is not installed any more, so its colours cannot be put back.`);
  for (const [id, colours] of Object.entries(themes)) if (!gone.includes(id)) next.recolour[id] = colours;
  if (!look.colours) return { ...next, ...(notes.length && { note: notes.join(' ') }) };
  const { chosen, put, remove } = look.colours;
  const now = desk.preferences.colours?.presets ?? [];
  const kept = now.filter(({ id }) => !remove.includes(id)).map((preset) => put.find(({ id }) => id === preset.id) ?? preset);
  const presets = [...kept, ...put.filter(({ id }) => !kept.some((preset) => preset.id === id))];
  const colours = { chosen: presets.some(({ id }) => id === chosen) ? chosen : null, presets };
  if (!isOwnColours(colours))
    throw new ToolError('These presets cannot be put back beside the ones of now. Delete or rename one first, see get_look.');
  return { ...next, colours, ...(notes.length && { note: notes.join(' ') }) };
}
