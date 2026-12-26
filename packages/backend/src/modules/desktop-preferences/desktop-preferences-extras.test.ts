import type { ConfigurationService } from '@/core/config/configuration.service';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ResetState } from '../system-reset/reset-state';
import { DEFAULT_DESKTOP_PREFERENCES, type DesktopPreferences, DesktopPreferencesService } from './desktop-preferences.service';

let root: string;
let service: DesktopPreferencesService;
const { workspace } = DEFAULT_DESKTOP_PREFERENCES;
const grid = { version: 1 as const, wide: { columns: 6 as const, tiles: [{ id: 'activity', x: 4 }] } };
const desktopIcons = { since: 20, places: { 'app:maps:store': [2, 3] as [number, number] } };
const desktopWidgets = [{ key: 'firstclock', widget: 'clock', size: 'small' as const, at: { from: 'right' as const, x: 12, y: 40 } }];
const arranged: DesktopPreferences = { ...DEFAULT_DESKTOP_PREFERENCES, workspace: { ...workspace, grid, desktopIcons, desktopWidgets } };
const main = () => path.join(root, 'state/desktop/7.json');
const extras = () => path.join(root, 'state/desktop-extras/7.json');
const json = async (file: string) => JSON.parse(await fs.readFile(file, 'utf8'));
/** The published build writes the whole file, without what it does not know. */
const publishedWrites = async (change: object) => {
  const { workspace, ...rest } = await json(main());
  await fs.writeFile(main(), JSON.stringify({ ...rest, workspace: { ...workspace, ...change } }));
};
const reset = (id: string) =>
  new ResetState(root).save({ version: 1, id, accounts: 'keep', users: [7], phase: 'complete', createdAt: 1 } as Parameters<ResetState['save']>[0]);

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-extras-'));
  service = new DesktopPreferencesService({ get: () => ({ dataDir: root }) } as unknown as ConfigurationService);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it('keeps what the published build does not know out of the file that it reads', async () => {
  await service.write(7, arranged);
  expect(Object.keys((await json(main())).workspace).sort()).toEqual(['hidden', 'order', 'pinnedApps', 'showAllApps', 'wide']);
  expect((await service.read(7)).workspace).toEqual(arranged.workspace);
  expect((await service.backupSnapshot(7)).workspace).toEqual(arranged.workspace);
  await service.write(7, DEFAULT_DESKTOP_PREFERENCES);
  expect((await service.read(7)).workspace).toEqual(workspace);
});

it('divides a file from a build between two releases as soon as the desktop is opened', async () => {
  await fs.mkdir(path.dirname(main()), { recursive: true });
  await fs.writeFile(main(), JSON.stringify({ ...arranged, unsplashLibrary: { kept: true } }));
  expect((await service.clientSnapshot(7)).preferences.workspace).toEqual(arranged.workspace);
  expect((await json(main())).workspace).toEqual(workspace);
  expect((await json(main())).unsplashLibrary).toEqual({ kept: true });
  expect((await service.read(7)).workspace).toEqual(arranged.workspace);
});

it('brings everything back after the published build was used, unless Home was changed there', async () => {
  await service.write(7, arranged);
  await publishedWrites({ pinnedApps: ['maps:store'] });
  expect((await service.read(7)).workspace).toEqual({ ...arranged.workspace, pinnedApps: ['maps:store'] });
  await publishedWrites({ hidden: ['storage'] });
  const { workspace } = await service.read(7);
  expect(workspace?.grid).toBeUndefined();
  expect(workspace?.desktopIcons).toEqual(desktopIcons);
  expect(workspace?.desktopWidgets).toEqual(desktopWidgets);
});

it('stays when a page of the published build saves everything it knows, unless Home was changed there', async () => {
  await service.write(7, arranged);
  const client = { generation: null };
  const old: DesktopPreferences = { ...DEFAULT_DESKTOP_PREFERENCES, workspace };
  await service.write(7, { ...old, density: 'compact' }, client);
  expect(await service.read(7)).toMatchObject({ density: 'compact', workspace: arranged.workspace });
  await service.write(7, { ...old, workspace: { ...workspace, hidden: ['storage'] } }, client);
  expect((await service.read(7)).workspace).toEqual({ ...workspace, hidden: ['storage'], desktopIcons, desktopWidgets });
  await service.write(7, old, { ...client, reset: true });
  expect((await service.read(7)).workspace).toEqual(workspace);
});

it('starts empty after a reset that did not know the file, and keeps it after a restore of everything', async () => {
  await reset('11111111-1111-4111-8111-111111111111');
  await service.write(7, arranged);
  expect((await service.read(7)).workspace?.grid).toEqual(grid);
  await fs.rm(path.join(root, 'state/orbis-reset'), { recursive: true });
  expect((await service.read(7)).workspace?.grid).toEqual(grid);
  await reset('22222222-2222-4222-8222-222222222222');
  expect((await service.read(7)).workspace).toEqual(workspace);
});

it('is cleared with the rest of the account by a reset', async () => {
  await service.write(7, arranged);
  await new ResetState(root).erasePreferences({ users: [7], accounts: 'keep' } as Parameters<ResetState['erasePreferences']>[0]);
  await expect(fs.stat(extras())).rejects.toMatchObject({ code: 'ENOENT' });
});

it('only misses an entry that is broken or comes from a later version, and keeps the later one', async () => {
  await service.write(7, arranged);
  const stored = await json(extras());
  stored.values['workspace.grid'].value = { version: 9 };
  stored.values['appearance.later'] = { value: 'glow' };
  await fs.writeFile(extras(), JSON.stringify(stored));
  expect((await service.read(7)).workspace).toEqual({ ...workspace, desktopIcons, desktopWidgets });
  await service.write(7, arranged);
  expect((await json(extras())).values['appearance.later']).toEqual({ value: 'glow' });
  await fs.writeFile(extras(), '{"version":1,"gen');
  expect((await service.read(7)).workspace).toEqual(workspace);
  await service.write(7, arranged);
  expect((await service.read(7)).workspace).toEqual(arranged.workspace);
});

it('keeps both files as they were when one cannot be written', async () => {
  await service.write(7, arranged);
  const before = [await json(main()), await json(extras())];
  await fs.rm(main());
  await fs.mkdir(main());
  vi.spyOn(service as unknown as { readStored: () => Promise<unknown> }, 'readStored').mockResolvedValue(arranged);
  await expect(service.write(7, DEFAULT_DESKTOP_PREFERENCES)).rejects.toThrow();
  expect(await json(extras())).toEqual(before[1]);
});

it('leaves the icons and the grid alone when the settings of another server arrive', async () => {
  await service.write(7, arranged);
  await service.updateSelected(7, (current) => ({ ...current, density: 'compact' }));
  expect(await service.read(7)).toMatchObject({ density: 'compact', workspace: arranged.workspace });
});
