import type { ConfigurationService } from '@/core/config/configuration.service';
import { builtInPalettes, palettesFrom } from '@runtipi/common/schemas/colour-palette';
import { addPreset, choosePreset, maximumOwnPresets, noOwnColours, shownPreset } from '@runtipi/common/schemas/colour-presets';
import { type } from 'arktype';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { desktopPreferencesSchema } from './desktop-preferences.dto';
import { extrasOf, withExtras, withoutExtras } from './desktop-preferences-extras';
import { coloursRevision, DEFAULT_DESKTOP_PREFERENCES, DesktopPreferencesService } from './desktop-preferences.service';
import { mergeSettingsPreferences, splitSettingsPreferences } from '../system-backups/settings-backup-preferences';

let directory: string;
let service: DesktopPreferencesService;
const preferencesFile = () => path.join(directory, 'state', 'desktop', '1.json');
const extrasFile = () => path.join(directory, 'state', 'desktop-extras', '1.json');
const { preset, colours } = addPreset(noOwnColours, { name: 'Purple', base: 'graphite', ...palettesFrom('#7c3aed') });
const purple = { ...DEFAULT_DESKTOP_PREFERENCES, ...choosePreset({ ...DEFAULT_DESKTOP_PREFERENCES, colours }, preset) };

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'own-colours-'));
  const config = mock<ConfigurationService>();
  config.get.calledWith('directories').mockReturnValue({ dataDir: directory } as never);
  service = new DesktopPreferencesService(config);
});
afterEach(() => fs.rm(directory, { recursive: true, force: true }));

it('keeps own presets and shows the chosen one', async () => {
  await service.write(1, purple);
  const read = await service.read(1);
  expect(read.colours).toEqual({ chosen: 'purple', presets: [preset] });
  expect(shownPreset(read)?.name).toBe('Purple');
  expect(read.preset).toBe('graphite');
});

it('loses nothing in an older Orbis, which shows the built-in preset it came from', async () => {
  await service.write(1, purple);
  const older = desktopPreferencesSchema.omit('colours').onDeepUndeclaredKey('reject');
  const disk = JSON.parse(await fs.readFile(preferencesFile(), 'utf8'));
  expect(older(disk)).not.toBeInstanceOf(type.errors);
  expect(disk.preset).toBe('graphite');
  // An older Orbis writes the preferences as it knows them, here with another name for the server.
  await fs.writeFile(preferencesFile(), JSON.stringify({ ...disk, serverName: 'Attic' }));
  const back = await service.read(1);
  expect(back.serverName).toBe('Attic');
  expect(shownPreset(back)?.name).toBe('Purple');
  await fs.writeFile(preferencesFile(), JSON.stringify({ ...disk, preset: 'ocean' }));
  const chosenThere = await service.read(1);
  expect(shownPreset(chosenThere)).toBeNull();
  expect(chosenThere.colours?.presets).toHaveLength(1);
});

it('keeps own presets when a browser that does not know them saves', async () => {
  await service.write(1, purple);
  const { colours: _unknown, ...sent } = await service.read(1);
  await service.write(1, { ...sent, serverName: 'Attic' });
  expect((await service.read(1)).colours?.presets).toHaveLength(1);
  await service.write(1, { ...sent, colours: noOwnColours });
  expect((await service.read(1)).colours).toBeUndefined();
});

it('loses only a damaged preset, not the others', async () => {
  await service.write(1, purple);
  const broken = { ...preset, id: 'broken', name: 'Broken', light: { ...preset.light, text: 'red' } };
  const stored = JSON.parse(await fs.readFile(extrasFile(), 'utf8'));
  stored.values.colours.value.presets.unshift(broken);
  await fs.writeFile(extrasFile(), JSON.stringify(stored));
  expect((await service.read(1)).colours).toEqual({ chosen: 'purple', presets: [preset] });
});

it('lets two windows change colours and something else at the same time', async () => {
  await service.write(1, purple);
  const loaded = await service.read(1);
  await service.write(1, { ...loaded, serverName: 'Attic' }, { generation: null, fields: 'serverName' });
  await service.write(1, { ...loaded, colours: { chosen: null, presets: [preset] } }, { generation: null, fields: 'colours' });
  expect(await service.read(1)).toMatchObject({ serverName: 'Attic', colours: { chosen: null, presets: [preset] } });
});

it('saves a preset only over the state it was changed from', async () => {
  const seen = coloursRevision(await service.read(1));
  await service.write(1, { ...(await service.read(1)), serverName: 'Attic' });
  await service.write(1, purple, { generation: null, fields: 'preset colours', colours: seen });
  await expect(service.write(1, purple, { generation: null, fields: 'preset colours', colours: seen })).rejects.toMatchObject({ status: 412 });
  expect(await service.read(1)).toMatchObject({ serverName: 'Attic', colours: purple.colours });
});

it('travels in a backup of the look, beside presets made since then', async () => {
  await service.write(1, purple);
  const { known, found } = withoutExtras(await service.backupSnapshot(1));
  const saved = { ...splitSettingsPreferences(known).themes };
  const later = addPreset(noOwnColours, { name: 'Later', base: 'ocean', ...builtInPalettes('ocean') });
  const now = { ...DEFAULT_DESKTOP_PREFERENCES, preset: 'ocean' as const, colours: { ...later.colours, chosen: later.preset.id } };
  const back = mergeSettingsPreferences(now, { themes: withExtras(saved, extrasOf('themes', found)) });
  expect(back).toMatchObject({ preset: 'graphite', colours: { chosen: 'purple', presets: [preset, later.preset] } });
  expect(mergeSettingsPreferences(now, { themes: { preset: 'ocean' } }).colours).toEqual({ chosen: null, presets: [later.preset] });
});

it('takes only colours, and only so many presets', () => {
  const allows = (value: unknown) => !(desktopPreferencesSchema({ ...DEFAULT_DESKTOP_PREFERENCES, colours: value }) instanceof type.errors);
  expect(allows(colours)).toBe(true);
  expect(allows({ chosen: 'somebody', presets: [preset] })).toBe(false);
  expect(allows({ chosen: null, presets: [{ ...preset, light: { ...preset.light, surface: 'var(--x)' } }] })).toBe(false);
  expect(allows({ chosen: null, presets: [preset, { ...preset, id: 'other' }] })).toBe(false);
  const many = Array.from({ length: maximumOwnPresets + 1 }, (_, index) => ({ ...preset, id: `p-${index}`, name: `P ${index}` }));
  expect(allows({ chosen: null, presets: many })).toBe(false);
  expect(allows({ chosen: null, presets: many.slice(1).map((entry) => ({ ...entry, ...builtInPalettes('ocean') })) })).toBe(true);
});
