import type { ConfigurationService } from '@/core/config/configuration.service';
import { type } from 'arktype';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { desktopPreferencesSchema } from './desktop-preferences.dto';
import { DEFAULT_DESKTOP_PREFERENCES, DesktopPreferencesService } from './desktop-preferences.service';

let directory: string;
let service: DesktopPreferencesService;
const weather = { name: 'Berlin', region: 'Germany', latitude: 52.52, longitude: 13.41, unit: 'celsius' } as const;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'weather-'));
  const config = mock<ConfigurationService>();
  config.get.calledWith('directories').mockReturnValue({ dataDir: directory } as never);
  service = new DesktopPreferencesService(config);
});
afterEach(() => fs.rm(directory, { recursive: true, force: true }));

it('has no place until one is chosen, and none again after it is turned off', async () => {
  expect((await service.read(1)).weather).toBeUndefined();
  await service.write(1, { ...DEFAULT_DESKTOP_PREFERENCES, weather });
  expect((await service.read(1)).weather).toEqual(weather);
  await service.write(1, { ...DEFAULT_DESKTOP_PREFERENCES, weather: null });
  expect((await service.read(1)).weather).toBeUndefined();
});

it('survives a browser and an older Orbis that do not know it', async () => {
  await service.write(1, { ...DEFAULT_DESKTOP_PREFERENCES, weather });
  await service.write(1, { ...DEFAULT_DESKTOP_PREFERENCES, serverName: 'Attic' });
  expect(await service.read(1)).toMatchObject({ serverName: 'Attic', weather });
  const file = path.join(directory, 'state', 'desktop', '1.json');
  const disk = JSON.parse(await fs.readFile(file, 'utf8'));
  expect(desktopPreferencesSchema.omit('weather').onDeepUndeclaredKey('reject')(disk)).not.toBeInstanceOf(type.errors);
  await fs.writeFile(file, JSON.stringify({ ...disk, serverName: 'Cellar' }));
  expect(await service.read(1)).toMatchObject({ serverName: 'Cellar', weather });
});

it('refuses a place that is none', () => {
  for (const wrong of [
    { ...weather, latitude: 91 },
    { ...weather, name: '' },
    { ...weather, unit: 'kelvin' },
    { ...weather, more: 1 },
  ])
    expect(desktopPreferencesSchema({ ...DEFAULT_DESKTOP_PREFERENCES, weather: wrong })).toBeInstanceOf(type.errors);
});
