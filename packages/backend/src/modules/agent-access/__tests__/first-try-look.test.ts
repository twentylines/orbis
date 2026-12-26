import { colourPresetLabels } from '@runtipi/common/schemas/colour-palette';
import type { ColoursView } from '@runtipi/common/schemas/look-change';
import { contrast, lchOf, rgbOf } from '@runtipi/common/schemas/colour-maths';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deskWorld } from './desk-world';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

type Values = Record<string, unknown>;
type Desk = Awaited<ReturnType<typeof deskWorld>>;
type Look = {
  showing: string;
  colours: { light?: Values; dark?: Values };
  theme?: Values;
  preset?: string;
};
let desk: Desk;
beforeEach(async () => {
  desk = await deskWorld();
});
afterEach(() => desk.clean());

const look = async () => (await desk.use('get_look')) as unknown as Look;
const save = async (change: Values) => desk.preferences.write(1, { ...(await desk.preferences.read(1)), ...change });
const purple = (hex: unknown) => {
  const [, chroma, hue] = lchOf(rgbOf(String(hex)));
  return chroma > 0.05 && hue > -1.6 && hue < -0.9;
};
const worked = (answer: Values) => {
  expect(answer).toMatchObject({ verified: true, changed: true });
  expect(JSON.stringify(answer).length).toBeLessThan(4000);
  return answer;
};

it('make my theme purple', async () => {
  await save({ preset: 'graphite' });
  const input = { colour: '#7c3aed', name: 'Purple' };
  const plan = (await desk.plan('change_colours', input)) as { effects: Values[]; look?: { colours?: { before: ColoursView; after: ColoursView } } };
  expect(plan.look?.colours).toMatchObject({ before: { name: 'Graphite' }, after: { name: 'Purple' } });
  worked(await desk.use('change_colours', input));
  const { showing, colours } = await look();
  expect(showing).toBe('Purple (own preset, made from Graphite)');
  expect(colours).toEqual(plan.look?.colours?.after.modes);
  for (const mode of ['light', 'dark'] as const) {
    const palette = colours[mode] as Record<string, string>;
    expect(purple(palette.accent)).toBe(true);
    expect(contrast(palette.text ?? '', palette.surface ?? '')).toBeGreaterThan(5);
  }
});

it('make my theme purple, while a theme from a package shows', async () => {
  await desk.installTheme();
  await desk.use('choose_look', { look: 'xp' });
  const answer = worked(await desk.use('change_colours', { colour: '#7c3aed' }));
  const { theme, colours } = await look();
  expect(theme).toMatchObject({ id: 'orbis-xp-copy' });
  expect(purple(colours.light?.accent) && purple(colours.light?.raised)).toBe(true);
  expect(colours.light?.surface).toBe('#ece9d8');
  expect((await desk.copies.colours('orbis-xp')).palettes.light.accent).toBe('#316ac5');

  worked(await desk.use('change_colours', { light: { accent: '#0a7a3c' } }));
  expect((await desk.themes.installed()).themes.map(({ id }) => id)).toEqual(['orbis-xp', 'orbis-xp-copy']);
  worked(await desk.undo(answer));
  expect(await look()).toMatchObject({ showing: 'Orbis XP', theme: { id: 'orbis-xp' } });
});

it('revert my theme to Graphite', async () => {
  const saved = await desk.preferences.read(1);
  await save({ preset: 'graphite', appearance: { ...saved.appearance, themeColour: '#8b5cf6', accent: '#ff0000' } });
  expect((await look()).showing).toBe('Graphite with own theme colour #8b5cf6 and own accent #ff0000');
  worked(await desk.use('choose_look', { look: 'Graphite' }));
  expect(await look()).toMatchObject({ showing: 'Graphite', preset: 'Graphite' });
  const again = await desk.use('choose_look', { look: 'my Graphite theme' });
  expect(again).toMatchObject({ verified: true, changed: false });
});

it('undo the theme you just made', async () => {
  await save({ preset: 'forest' });
  const made = await desk.use('change_colours', { colour: '#7c3aed', name: 'Purple' });
  // The person keeps working: another own preset must survive the undo.
  await desk.use('change_colour_presets', { preset: 'Ocean', do: 'duplicate', name: 'Sea' });
  worked(await desk.undo(made));
  expect((await look()).showing).toBe('Forest');
  expect((await desk.preferences.read(1)).colours?.presets.map(({ name }) => name)).toEqual(['Sea']);
});

it('undoes hours later, one step at a time, whatever else changed meanwhile', async () => {
  await save({ preset: 'forest' });
  const made = await desk.use('change_colours', { colour: '#7c3aed', name: 'Purple' });
  const chosen = await desk.use('choose_look', { look: 'Ocean' });
  await save({ density: 'compact' });
  worked(await desk.undo(chosen));
  expect((await look()).showing).toContain('Purple');
  worked(await desk.undo(made));
  expect((await look()).showing).toBe('Forest');
  expect(await desk.preferences.read(1)).toMatchObject({ density: 'compact' });
  expect((await desk.preferences.read(1)).colours).toBeUndefined();
});

it('keeps a look that the person chose since then', async () => {
  await desk.installTheme();
  await save({ preset: 'forest' });
  await desk.use('choose_look', { look: 'Orbis XP' });
  const made = await desk.use('choose_look', { look: 'Ocean' });
  await desk.themes.choose(1, { theme: null });
  await save({ preset: 'amber' });
  expect((await desk.undo(made)).note).toContain('Their newer values were kept');
  expect((await look()).showing).toBe('Amber');

  const copy = await desk.use('change_colour_presets', { preset: 'Ocean', do: 'duplicate', name: 'Sea' });
  const { colours } = await desk.preferences.read(1);
  const [sea] = colours?.presets ?? [];
  if (!colours || !sea) throw new Error('No copy');
  await save({ preset: sea.base, colours: { ...colours, chosen: sea.id } });
  expect((await desk.undo(copy)).note).toContain('Sea is in use, so it stays');
  expect((await look()).showing).toContain('Sea');
});

it('keeps colours of a preset that the person changed since then', async () => {
  await save({ preset: 'forest' });
  const made = await desk.use('change_colours', { colour: '#7c3aed', name: 'Purple' });
  const { colours } = await desk.preferences.read(1);
  const [purples] = colours?.presets ?? [];
  if (!colours || !purples) throw new Error('No preset');
  const edited = { ...purples, dark: { ...purples.dark, accent: '#ffcc00' } };
  await save({ colours: { ...colours, presets: [edited] } });
  await desk.undo(made);
  expect((await look()).showing).toBe('Forest');
  expect((await desk.preferences.read(1)).colours?.presets).toEqual([edited]);
});

it('takes back the colours of a theme copy only while they are the ones it gave', async () => {
  await desk.installTheme();
  await desk.use('choose_look', { look: 'xp' });
  await desk.use('change_colours', { colour: '#7c3aed' });
  const accent = async () => (await desk.copies.colours('orbis-xp-copy')).palettes.light.accent;
  const purpleAccent = await accent();
  const green = await desk.use('change_colours', { light: { accent: '#0a7a3c' } });
  worked(await desk.use('choose_look', { look: 'Ocean' }));
  worked(await desk.undo(green));
  expect(await accent()).toBe(purpleAccent);
  expect((await desk.undo(green)).note).toContain('Their newer values were kept');
  expect((await look()).showing).toBe('Ocean');
});

it.each(['default', 'normal', 'the original look', 'Orbis'])('back to normal: %s', async (words) => {
  await desk.installTheme();
  await save({ preset: 'graphite' });
  await desk.use('choose_look', { look: 'Orbis XP', scheme: 'olive' });
  expect(await look()).toMatchObject({ showing: 'Orbis XP, Olive green', theme: { scheme: 'olive' }, colours: { light: { accent: '#667440' } } });
  worked(await desk.use('choose_look', { look: words }));
  expect(await look()).toMatchObject({ showing: 'Graphite', preset: 'Graphite' });
});

it('says what can be chosen instead of that something is gone', async () => {
  await desk.installTheme();
  await expect(desk.use('choose_look', { look: 'Vaporwave' })).rejects.toThrow(/no look called "Vaporwave".*Graphite.*Orbis XP.*default/);
  await expect(desk.use('choose_look', { look: 'Orbis XP', scheme: 'Blue' })).rejects.toThrow(/standard, Olive green/);
  await expect(desk.use('change_colour_presets', { preset: 'Graphite', do: 'delete' })).rejects.toThrow(/built in and stays/);
});

it('changes only some colours in place, renames and deletes', async () => {
  await save({ preset: 'graphite' });
  worked(await desk.use('change_colours', { dark: { accent: '#a78bfa' } }));
  expect((await look()).showing).toBe('Graphite (edited) (own preset, made from Graphite)');
  worked(await desk.use('change_colours', { light: { text: '#ffffff' } }));
  const { colours } = await desk.preferences.read(1);
  expect(colours?.presets).toHaveLength(1);
  expect(colours?.presets[0]?.dark.accent).toBe('#a78bfa');
  expect(contrast(colours?.presets[0]?.light.text ?? '', colours?.presets[0]?.light.surface ?? '')).toBeGreaterThan(5);
  worked(await desk.use('change_colour_presets', { preset: 'Graphite (edited)', do: 'rename', name: 'Night' }));
  const gone = worked(await desk.use('change_colour_presets', { preset: 'Night', do: 'delete' }));
  expect((await look()).showing).toBe(colourPresetLabels.graphite);
  worked(await desk.undo(gone));
  expect((await look()).showing).toContain('Night');
});

it('leaves everything as it was when the last part cannot be saved', async () => {
  await desk.installTheme();
  await save({ preset: 'graphite' });
  await desk.use('choose_look', { look: 'Orbis XP' });
  desk.world.refuse = '/themes/mine';
  await expect(desk.use('change_colours', { colour: '#7c3aed' })).rejects.toThrow('Refused');
  await expect(desk.use('choose_look', { look: 'Ocean' })).rejects.toThrow('Refused');
  desk.world.refuse = undefined;
  expect((await desk.themes.installed()).themes.map(({ id }) => id)).toEqual(['orbis-xp']);
  expect((await desk.preferences.read(1)).preset).toBe('graphite');
  expect((await look()).showing).toBe('Orbis XP');
});

it('says so at once when the theme decides all of a change, instead of asking about nothing', async () => {
  await desk.installTheme();
  await desk.use('choose_look', { look: 'xp' });
  desk.world.decides = ['wallpaper'];
  const { revision } = (await desk.use('get_desktop_preferences')) as { revision: string };
  const change = { wallpaperMode: 'custom', wallpaperPreset: 'ocean' };
  await expect(desk.plan('save_desktop_preferences', { revision, preferences: change })).rejects.toThrow(
    'The current theme decides this itself: wallpaper.',
  );
  const both = await desk.plan('save_desktop_preferences', { revision, preferences: { ...change, serverName: 'Attic' } });
  expect(both.effects).toContainEqual({ label: 'Used', value: 'The current theme decides this itself, so it stays: wallpaper.' });
});
