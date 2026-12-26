import { deskWorld } from './desk-world';
import type { ColoursView, LookChange } from '@runtipi/common/schemas/look-change';
import { contrast, hueDistance, lchOf, rgbOf } from '@runtipi/common/schemas/colour-maths';
import { builtInPalettes, colourPresetLabels, type Palette, paletteKeys } from '@runtipi/common/schemas/colour-palette';
import { addPreset, choosePreset, editPreset } from '@runtipi/common/schemas/colour-presets';
import { sameJson } from '@/common/values';
import { hideSecretsDeep } from '../agent-secrets';
import { readDesk, saveDesk } from '../desk';
import { lookChanging } from '../look-tools';
import { folder, png } from '../../themes/__tests__/theme-package.fixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

it('make it purple: panels, bars, text, accents and the wallpaper in one change, and back in one', async () => {
  await save({ preset: 'forest', wallpaperMode: 'custom', wallpaperPreset: 'ocean' });
  const input = { colour: '#7c3aed', name: 'Purple' };
  const plan = (await desk.plan('change_colours', input)) as { effects: { label: string }[]; look?: LookChange };
  expect(plan.effects.map(({ label }) => label)).toContain('Wallpaper');
  expect(plan.look?.wallpaper).toMatchObject({ before: { picture: 'ocean' }, after: { picture: 'match-colours', shown: 'graphite' } });
  expect(purple(plan.look?.wallpaper?.after.tint)).toBe(true);
  const answer = worked(await desk.use('change_colours', input)) as { undo?: { tool: string; arguments: Values } };
  const { colours } = await look();
  for (const mode of ['light', 'dark'] as const) {
    const palette = colours[mode] as Palette;
    for (const key of paletteKeys) expect(hueDistance(lchOf(rgbOf(palette[key]))[2], lchOf(rgbOf('#7c3aed'))[2])).toBeLessThan(0.35);
    for (const under of [palette.surface, palette.raised]) {
      expect(contrast(palette.text, under)).toBeGreaterThan(5);
      expect(contrast(palette.muted, under)).toBeGreaterThan(4.5);
      expect(contrast(palette.accent, under)).toBeGreaterThan(3);
    }
  }
  expect(answer.undo).toBeTruthy();
  await desk.use(answer.undo?.tool ?? '', answer.undo?.arguments ?? {});
  expect(await desk.preferences.read(1)).toMatchObject({ preset: 'forest', wallpaperMode: 'custom', wallpaperPreset: 'ocean' });
});

it('keeps an own photo unless it is asked for too', async () => {
  const image = 'a'.repeat(64);
  await save({ wallpaperMode: 'custom', appearance: { wallpaperImage: image } });
  const plan = (await desk.plan('change_colours', { colour: '#7c3aed' })) as { look?: LookChange };
  expect(plan.look?.wallpaper).toBeUndefined();
  const both = (await desk.plan('change_colours', { colour: '#7c3aed', wallpaper: 'match-colours' })) as { look?: LookChange };
  expect(both.look?.wallpaper).toMatchObject({ before: { picture: 'uploaded' }, after: { picture: 'match-colours' } });
});

it('reports the mode on screen and a different saved preference separately', async () => {
  await save({ mode: 'dark' });
  expect(await look()).toMatchObject({ mode: 'dark' });
  expect(await look()).not.toHaveProperty('saved_mode');
  await desk.installTheme();
  await desk.use('choose_look', { look: 'xp' });
  expect(await look()).toMatchObject({ mode: 'light', saved_mode: 'dark' });
  await desk.use('choose_look', { mode: 'light' });
  expect(await look()).not.toHaveProperty('saved_mode');
});

it('frees an unused theme copy on undo and never deletes a later copy with the same colours', async () => {
  await desk.installTheme();
  await desk.use('choose_look', { look: 'xp' });
  const edit = () => desk.use('change_colours', { colour: '#7c3aed' });
  const first = await edit();
  worked(await desk.undo(first));
  expect((await desk.themes.installed()).themes.map(({ id }) => id)).toEqual(['orbis-xp']);
  await edit();
  await desk.undo(first);
  expect((await desk.themes.installed()).themes).toHaveLength(2);
});

it.each(['another account', 'chosen again', 'renamed'])('keeps a reused copy on undo (%s)', async (use) => {
  await desk.installTheme();
  await desk.use('choose_look', { look: 'xp' });
  const answer = await desk.use('change_colours', { colour: '#7c3aed' });
  const theme = 'orbis-xp-copy';
  if (use === 'renamed') {
    const replace = (await desk.copies.colours(theme)).digest;
    await desk.themes.install(folder(theme), 'file', { replace });
  } else await desk.themes.choose(use === 'another account' ? 2 : 1, { theme });
  await desk.undo(answer);
  expect((await desk.themes.installed()).themes).toHaveLength(2);
  if (use === 'another account') expect((await desk.themes.current(2)).theme).toBe(theme);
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

it('leaves all 24 draft slots available beside an unfinished panel clone', async () => {
  await desk.installTheme();
  await desk.use('clone_theme', { from: 'orbis-xp', name: 'Quiet' });
  for (let i = 0; i < 24; i++) await desk.drafts.save(folder(`mine-${i}`), 'person');
  expect(await desk.drafts.list()).toHaveLength(25);
  await expect(desk.drafts.save(folder('extra'), 'person')).rejects.toThrow('24 theme drafts');
  expect((await desk.themes.installed()).themes).toHaveLength(1);
});

it('expires unfinished panel clones after a day, preserving active and explicitly saved drafts', async () => {
  await desk.installTheme();
  const clone = await desk.use('clone_theme', { from: 'orbis-xp', name: 'Saved' });
  const { files } = await desk.drafts.completed(new Map(), { id: String(clone.id), version: 'draft' }, true);
  await desk.drafts.save(files, 'ai', String(clone.digest), true);
  await desk.use('clone_theme', { from: 'orbis-xp', name: 'Abandoned' });
  await desk.drafts.clone('orbis-xp', 'Active', null, () => true);
  await desk.drafts.save(folder('mine'), 'person');
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 25 * 3600000);
  try {
    expect((await desk.drafts.list()).map(({ name }) => name).sort()).toEqual(['Active', 'Saved', 'Theme mine']);
    await desk.use('clone_theme', { from: 'orbis-xp', name: 'Abandoned' });
  } finally {
    clock.mockRestore();
  }
});

it('a darker copy with rounder buttons, in whichever order it is tried', async () => {
  const dark = { surface: '#1b2230', text: '#e8ecf4' };
  await desk.installTheme();
  await desk.use('choose_look', { look: 'Orbis XP' });
  const clone = await desk.use('clone_theme', { from: 'orbis-xp', name: 'Night' });
  expect(clone.next).toContain('install_theme');
  const early = { name: 'Night', preset: 'Graphite', dark };
  await expect(desk.use('change_colours', early)).rejects.toThrow('Night is a theme draft that is not in use yet');
  expect(await look()).toMatchObject({ showing: 'Orbis XP', theme: { id: 'orbis-xp' } });

  const onto = { id: String(clone.id), version: 'draft' as const };
  const addCss = '[part="button"] { border-radius: 10px; }';
  const { files } = await desk.drafts.completed(new Map(), onto, true, { addCss });
  const saved = await desk.drafts.save(files, 'ai', String(clone.digest), true);
  if (!saved.saved) throw new Error(JSON.stringify(saved.messages));
  await desk.drafts.approve(onto.id, saved.digest);
  worked(await desk.use('choose_look', { look: 'Night' }));
  worked(await desk.use('change_colours', { ...early, dark: { surface: '#1B2230', text: '#E8ECF4' } }));
  expect(await look()).toMatchObject({ theme: { id: onto.id, name: 'Night' }, colours: { dark } });
  const { 'theme.css': css } = (await desk.drafts.texts(onto.id, 'installed')).files;
  expect(css).toContain('border-radius: 10px');
  expect((await desk.themes.installed()).themes.map(({ id }) => id)).toEqual(['orbis-xp', onto.id]);
});

it('copies the scheme that shows, without the letters of the other ones', async () => {
  const css = ':root { --letters: #ffffff; } :root[scheme="olive"] { --letters: #f0f4e0; } :root[scheme="grey"] { --letters: #10131f; }';
  const schemes = [
    { id: 'olive', name: 'Olive green', tokens: { accent: '#667440' } },
    { id: 'grey', name: 'Grey', tokens: { accent: '#5a6fa8' } },
  ];
  await desk.installTheme({ schemes }, { 'theme.css': Buffer.from(css) });
  const cloned = async (name: string) => {
    const { id } = await desk.use('clone_theme', { from: 'orbis-xp', name });
    return (await desk.drafts.texts(String(id), 'draft')).files;
  };
  const plain = await cloned('Plain');
  expect(plain['theme.css']).toContain('#ffffff');
  expect(plain['theme.css']).not.toMatch(/scheme|#f0f4e0|#10131f/);
  expect(JSON.parse(plain['theme.json'] ?? '')).not.toHaveProperty('schemes');
  await desk.use('choose_look', { look: 'Orbis XP', scheme: 'Olive green' });
  const olive = await cloned('Olive night');
  expect(olive['theme.css']).toContain('#f0f4e0');
  expect(JSON.parse(olive['theme.json'] ?? '').tokens.accent).toBe('#667440');
});

it('a name that a theme and a preset share means the theme', async () => {
  await save({ preset: 'graphite' });
  worked(await desk.use('change_colours', { colour: '#7c3aed', name: 'Orbis XP' }));
  await desk.installTheme();
  worked(await desk.use('choose_look', { look: 'orbis xp' }));
  expect(await look()).toMatchObject({ theme: { id: 'orbis-xp' } });
  await desk.use('choose_look', { look: 'default' });
  await expect(desk.use('change_colours', { colour: '#0a7a3c', name: 'Orbis XP' })).rejects.toThrow('theme already has this name');
});

it('starts from a preset without leaving the theme', async () => {
  await desk.installTheme();
  await desk.use('choose_look', { look: 'Orbis XP' });
  worked(await desk.use('change_colours', { preset: 'Forest', dark: { accent: '#6fbf8f' }, name: 'Woods' }));
  const { theme, colours } = await look();
  expect(theme).toMatchObject({ name: 'Woods' });
  expect(colours.light?.surface).not.toBe('#ece9d8');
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
  expect((await desk.undo(made)).note).toContain('A newer look was chosen since then');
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
  await desk.copies.recolour('orbis-xp-copy', { light: { accent: '#aa0000' } });
  expect((await desk.undo(green)).note).toContain('Their newer values were kept');
  expect(await accent()).toBe('#aa0000');
  expect((await look()).showing).toBe('Ocean');
});

it('says which wallpaper of a theme goes with new colours, before, while and after they show', async () => {
  const pink = { id: 'pink', name: 'Pink', tokens: { accent: '#b93e75', background: '#a8557f' }, wallpaper: 'assets/pink.png' };
  await desk.installTheme({ wallpaper: 'assets/hills.png', schemes: [pink] }, { 'assets/pink.png': png(), 'assets/hills.png': png(5, 5) });
  await desk.use('choose_look', { look: 'xp' });
  expect(await look()).toMatchObject({ wallpaper: 'Standard' });
  const plan = (await desk.plan('change_colours', { colour: '#dc2626' })) as { effects: Values[]; look?: { colours?: { after: ColoursView } } };
  expect(plan.effects).toContainEqual({ label: 'Wallpaper', value: 'Standard → Pink' });
  expect(plan.look?.colours?.after.wallpaper?.url).toMatch(/^\/api\/themes\/files\/\w+\/assets\/pink\.png$/);
  await desk.use('change_colours', { colour: '#dc2626' });
  expect(await look()).toMatchObject({ showing: 'Orbis XP copy', wallpaper: 'Pink' });
  const worn = async () => {
    const copy = (await desk.themes.installed()).themes.find(({ id }) => id === 'orbis-xp-copy');
    const loaded = copy && (await desk.themes.load(copy));
    return loaded && 'manifest' in loaded ? loaded.manifest.wallpaper : undefined;
  };
  expect(await worn()).toBe('assets/pink.png');
  const blue = await desk.use('change_colours', { colour: '#2563eb' });
  expect(await look()).toMatchObject({ wallpaper: 'Standard' });
  worked(await desk.undo(blue));
  expect(await look()).toMatchObject({ wallpaper: 'Pink' });
  expect(await worn()).toBe('assets/pink.png');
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

const presetNamed = async (name: string) => (await desk.preferences.read(1)).colours?.presets.find((preset) => preset.name === name);
/** What a person does in the browser. */
const paint = async (name: string, accent: string) => {
  const saved = await desk.preferences.read(1);
  const preset = await presetNamed(name);
  if (!saved.colours || !preset) throw new Error(`No ${name}`);
  await save({ colours: editPreset(saved.colours, preset.id, { light: { accent } }).colours });
};
const plannedBefore = async (tool: string, input: Values) => {
  const before = await readDesk(desk.api);
  const planned = await lookChanging[tool]?.plan(before, input, desk.api);
  if (!planned) throw new Error(`No ${tool}`);
  return () => saveDesk(desk.api, before, planned.next);
};
const violet = { colour: '#7c3aed', name: 'Violet' };

it('makes it purple, changes more, and brings Graphite back', async () => {
  await save({ preset: 'graphite' });
  const steps = [
    await desk.use('change_colours', { colour: '#7c3aed', name: 'Purple' }),
    await desk.use('change_colours', { dark: { accent: '#ff88cc' } }),
    await desk.use('change_colours', { light: { background: '#ffe0f0' } }),
    await desk.use('change_colour_presets', { preset: 'Purple', do: 'rename', name: 'Pink' }),
  ];
  for (const step of [...steps].reverse()) worked(await desk.undo(step));
  expect(await look()).toMatchObject({ showing: 'Graphite', colours: builtInPalettes('graphite') });
  await desk.use('change_colours', { colour: '#7c3aed', name: 'Purple' });
  await desk.use('change_colours', { dark: { accent: '#ff88cc' } });
  worked(await desk.use('choose_look', { look: 'my Graphite' }));
  expect(await look()).toMatchObject({ showing: 'Graphite', colours: builtInPalettes('graphite') });
});

describe('a look that other people change too', () => {
  it('keeps what somebody saved between a change and its failure', async () => {
    await desk.installTheme();
    await desk.use('choose_look', { look: 'xp' });
    desk.world.refuse = '/themes/mine';
    desk.world.meanwhile = async () => {
      const saved = await desk.preferences.read(1);
      const added = addPreset(saved.colours, { name: 'Later', base: 'frost', ...builtInPalettes('frost') });
      await save({ colours: added.colours });
    };
    const answer = await desk.use('change_colours', { preset: 'Ocean', ...violet });
    expect(answer).toMatchObject({ verified: false, partial: true });
    expect(await presetNamed('Later')).toBeDefined();
  });
  it('never paints over new colours of a theme copy', async () => {
    await desk.installTheme();
    await desk.use('choose_look', { look: 'xp' });
    await desk.use('change_colours', { colour: '#7c3aed' });
    const go = await plannedBefore('change_colours', { light: { accent: '#116633' } });
    await desk.copies.recolour('orbis-xp-copy', { light: { border: '#cecece' } });
    await expect(go()).rejects.toThrow('changed meanwhile');
    expect((await desk.copies.colours('orbis-xp-copy')).palettes.light.border).toBe('#cecece');
  });
  it('installs no second copy when somebody was first, and none of a theme that was updated', async () => {
    await desk.installTheme();
    await desk.use('choose_look', { look: 'xp' });
    const go = await plannedBefore('change_colours', { colour: '#7c3aed' });
    await desk.copies.copy('orbis-xp');
    await expect(go()).rejects.toThrow('Another copy was made meanwhile');
    expect((await desk.themes.installed()).themes.map(({ id }) => id)).toEqual(['orbis-xp', 'orbis-xp-copy']);
    await expect(desk.copies.copy('orbis-xp', null, { digest: 'a'.repeat(64) })).rejects.toThrow('changed meanwhile');
  });
  it('asks again when the preset or the theme of a card changed', async () => {
    await desk.use('change_colours', violet);
    await desk.use('choose_look', { look: 'Ocean' });
    const input = { preset: 'Violet', do: 'delete' };
    const card = await desk.plan('change_colour_presets', input);
    expect(sameJson(card, await desk.plan('change_colour_presets', input))).toBe(true);
    await paint('Violet', '#123456');
    expect(sameJson(card, await desk.plan('change_colour_presets', input))).toBe(false);
    await desk.installTheme();
    const theme = await desk.plan('choose_look', { look: 'Orbis XP' });
    const [{ digest } = { digest: '' }] = (await desk.themes.installed()).themes;
    await desk.themes.remove('orbis-xp', digest);
    await desk.themes.install(
      folder('orbis-xp', '1.0.1', {
        'theme.json': JSON.stringify({ api: 1, id: 'orbis-xp', name: 'Orbis XP', version: '1.0.1', tokens: { surface: '#ece9d8' } }),
      }),
      'file',
    );
    expect(sameJson(theme, await desk.plan('choose_look', { look: 'Orbis XP' }))).toBe(false);
  });
});

describe('an undo', () => {
  it('brings back a preset that was deleted meanwhile', async () => {
    await desk.use('change_colours', violet);
    const before = (await look()).colours;
    const away = await desk.use('choose_look', { look: 'Ocean' });
    await desk.use('change_colour_presets', { preset: 'Violet', do: 'delete' });
    const answer = worked(await desk.undo(away));
    expect(answer.note).toContain('Violet had been deleted');
    expect(await look()).toMatchObject({ preset: 'Violet', colours: before });
  });
  it('says plainly that a theme is gone and what is nearest', async () => {
    await save({ preset: 'graphite' });
    await desk.installTheme();
    await desk.use('choose_look', { look: 'xp' });
    const purples = await desk.use('change_colours', { colour: '#7c3aed' });
    await desk.themes.remove('orbis-xp');
    await expect(desk.undo(purples)).rejects.toThrow(/Orbis XP is not installed any more.*Nothing was changed.*nearest look is Graphite/);
    const red = await desk.use('change_colours', { light: { accent: '#aa0000' } });
    await desk.themes.remove('orbis-xp-copy');
    await expect(desk.undo(red)).rejects.toThrow(/Orbis XP copy is not installed any more/);
  });
  it('keeps a newer look and says so', async () => {
    await save({ preset: 'graphite' });
    const ocean = await desk.use('choose_look', { look: 'Ocean' });
    await desk.use('change_colours', violet);
    expect(await desk.undo(ocean)).toMatchObject({ changed: false, note: 'A newer look was chosen since then, so it stays.' });
    expect((await look()).preset).toBe('Violet');
  });
  it('works when a theme turned from light to dark through its colours', async () => {
    await desk.installTheme();
    await desk.use('choose_look', { look: 'xp' });
    await desk.use('change_colours', { colour: '#7c3aed' });
    const before = await look();
    const input = { light: { surface: '#000000' } };
    expect((await desk.plan('change_colours', input)).effects).toContainEqual({ label: 'Light and dark', value: 'Light → Dark' });
    const black = worked(await desk.use('change_colours', input));
    expect(Object.keys((await look()).colours)).toEqual(['dark']);
    worked(await desk.undo(black));
    expect(await look()).toEqual(before);
  });
  it('survives the filter for secrets, whatever a preset is called', async () => {
    await desk.use('change_colours', { ...violet, name: 'Secret Garden' });
    const gone = await desk.use('change_colour_presets', { preset: 'Secret Garden', do: 'delete' });
    const seen = hideSecretsDeep(gone) as Values;
    expect(JSON.stringify(seen)).not.toContain('[hidden]');
    worked(await desk.undo(seen));
    expect((await look()).preset).toBe('Secret Garden');
  });
});

it('means the built-in Graphite, whatever somebody calls a preset', async () => {
  await desk.use('choose_look', { look: 'Ocean' });
  await desk.use('change_colours', { colour: '#7c3aed', name: 'Graphite!' });
  worked(await desk.use('choose_look', { look: 'Graphite' }));
  expect((await look()).showing).toBe('Graphite');
  worked(await desk.use('choose_look', { look: 'Graphite!' }));
  expect((await look()).preset).toBe('Graphite!');
});

it('tells the colours that the dashboard shows', async () => {
  const palettes = builtInPalettes('graphite');
  const pale = { ...palettes, light: { ...palettes.light, text: palettes.light.surface } };
  const { preset, colours } = addPreset(undefined, { name: 'Pale', base: 'graphite', ...pale });
  await save(choosePreset({ preset: 'graphite', colours }, preset));
  const { text, surface } = (await look()).colours.light ?? {};
  expect(contrast(String(text), String(surface))).toBeGreaterThan(5);
  const { look: card } = await desk.plan('choose_look', { look: 'Ocean' });
  expect(card?.colours?.before.modes.light?.text).toBe(text);
});
