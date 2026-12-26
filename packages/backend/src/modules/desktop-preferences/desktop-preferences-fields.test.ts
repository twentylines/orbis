import type { ConfigurationService } from '@/core/config/configuration.service';
import { revisionOf } from '@/common/revision';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_DESKTOP_PREFERENCES, type DesktopPreferences, DesktopPreferencesService } from './desktop-preferences.service';

let root: string;
let service: DesktopPreferencesService;
const { workspace } = DEFAULT_DESKTOP_PREFERENCES;
const grid = { version: 1 as const, wide: { columns: 6 as const, tiles: [{ id: 'activity', x: 4 }] } };
const desktopIcons = { since: 20 };
const arranged: DesktopPreferences = { ...DEFAULT_DESKTOP_PREFERENCES, workspace: { ...workspace, grid, desktopIcons } };

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-fields-'));
  service = new DesktopPreferencesService({ get: () => ({ dataDir: root }) } as unknown as ConfigurationService);
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

it('changes only the fields that were named, whatever else is in what was sent', async () => {
  const generation = null;
  await service.write(7, arranged);
  const old: DesktopPreferences = { ...DEFAULT_DESKTOP_PREFERENCES, serverName: 'Older' };
  await Promise.all([
    service.write(7, { ...old, density: 'compact' }, { generation, fields: 'density' }),
    service.write(7, { ...old, workspace: { ...workspace, pinnedApps: ['maps:store'] } }, { generation, fields: 'workspace.pinnedApps' }),
    service.write(7, { ...old, appearance: { textScale: 110 } as never }, { generation, fields: 'appearance.textScale' }),
  ]);
  const saved = await service.read(7);
  expect(saved).toMatchObject({ serverName: 'Server', density: 'compact', appearance: { textScale: 110 } });
  expect(saved.workspace).toEqual({ ...arranged.workspace, pinnedApps: ['maps:store'] });
  await service.write(7, old, { generation, fields: 'workspace.grid' });
  expect((await service.read(7)).workspace).toEqual({ ...workspace, pinnedApps: ['maps:store'], desktopIcons });
  await service.write(7, old, { generation, fields: '' });
  expect((await service.read(7)).density).toBe('compact');
  for (const fields of ['workspace.order', 'density.a', 'workspace.%E0%A4%A']) {
    const { order: _order, ...rest } = workspace;
    await expect(service.write(7, { ...old, workspace: rest as never }, { generation, fields })).rejects.toThrow('which settings changed');
  }
  await service.write(7, { ...old, serverName: 'All of it' }, { generation, reset: true });
  expect(await service.read(7)).toMatchObject({ serverName: 'All of it', density: 'comfortable', workspace });
});

it('changes how one app opens without the other apps', async () => {
  const saved = { mode: 'window' as const, apps: { 'maps.old:store': { mode: 'tab' as const }, 'notes:store': { mode: 'tab' as const } } };
  await service.write(7, { ...arranged, appLaunch: saved });
  const older: DesktopPreferences = { ...arranged, appLaunch: { mode: 'tab', apps: { 'maps.old:store': { mode: 'window' } } } };
  const open = async (fields: string) => {
    await service.write(7, older, { generation: null, fields });
    return (await service.read(7)).appLaunch;
  };
  expect(await open('appLaunch.apps.maps.old%3Astore')).toEqual({ ...saved, apps: { ...saved.apps, 'maps.old:store': { mode: 'window' } } });
  expect(await open('appLaunch.apps.notes%3Astore')).toEqual({ mode: 'window', apps: { 'maps.old:store': { mode: 'window' } } });
  expect(await open('appLaunch.mode')).toEqual(older.appLaunch);
});

it('refuses an arrangement that was made from an older one, but not over other settings', async () => {
  await service.write(7, arranged);
  const read = async () => revisionOf((await service.read(7)).workspace);
  const seen = await read();
  await service.write(7, { ...arranged, density: 'compact' }, { generation: null, fields: 'density' });
  const change = (hidden: ('activity' | 'storage')[]) =>
    service.write(7, { ...arranged, workspace: { ...workspace, hidden } }, { generation: null, fields: 'workspace.hidden', workspace: seen });
  const answers = await Promise.allSettled([change(['activity']), change(['storage'])]);
  expect(answers.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
  expect(await service.read(7)).toMatchObject({ density: 'compact', workspace: { hidden: ['activity'], grid } });
});

it('refuses a change that was made from older preferences', async () => {
  await service.write(7, arranged);
  const loaded = revisionOf(JSON.parse(JSON.stringify(await service.read(7))));
  const change = (serverName: string) => service.write(7, { ...arranged, serverName }, { generation: null, loaded });
  const answers = await Promise.allSettled([change('First'), change('Second')]);
  expect(answers.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
  expect((await service.read(7)).serverName).toBe('First');
});
