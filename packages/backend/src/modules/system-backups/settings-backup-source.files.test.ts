import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defaultSettingsBackupSelection } from '@runtipi/common/schemas/settings-backup';
import { backupMaintenanceActive, setResetRecoveryRequired } from '@/common/backup-maintenance';
import { backupDiskActive } from '@/common/backup-disk';
import { DesktopPreferencesService, DEFAULT_DESKTOP_PREFERENCES } from '../desktop-preferences/desktop-preferences.service';
import { DesktopWallpaperService } from '../desktop-preferences/desktop-wallpaper.service';
import { wav } from '../themes/__tests__/sound.fixture';
import { folder } from '../themes/__tests__/theme-package.fixture';
import { ThemeSoundsService } from '../themes/theme-sounds.service';
import { ThemeStoreService } from '../themes/theme-store.service';
import { WidgetLibraryService } from '../widgets/widget-library.service';
import { WidgetPlacesService } from '../widgets/widget-places.service';
import { SettingsBackupSourceService, type SettingsBackupSourceProgress } from './settings-backup-source.service';
import { openSettingsBackupReview } from './settings-backup-review';
import { readSettingsAssetPart } from './settings-backup-assets';
import { stabilizeDarwinFixtureCreation, stabilizeExistingDarwinFixtures } from './darwin-files.fixture';

let root: string;
let restore: () => void;
let source: SettingsBackupSourceService;
let desktop: DesktopPreferencesService;
let wallpaper: DesktopWallpaperService;
let themes: ThemeStoreService;
let sounds: ThemeSoundsService;
const recheck = vi.fn();
const passphrase = 'portable fixture passphrase';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const configuration = vi.fn();
const options = () => ({
  ownerId: 7,
  recheck,
  selection: defaultSettingsBackupSelection(),
  passphrase,
  directory: root,
  destination: path.join(root, 'saved.orbis-settings'),
  signal: new AbortController().signal,
});
beforeEach(async () => {
  if (!process.env.TMPDIR) throw new Error('Project-scoped TMPDIR required');
  root = await fs.realpath(await fs.mkdtemp(path.join(process.env.TMPDIR, 'settings-source-')));
  restore = stabilizeDarwinFixtureCreation(() => root);
  vi.resetAllMocks();
  setResetRecoveryRequired(false);
  recheck.mockResolvedValue(undefined);
  configuration.mockImplementation((key) => {
    if (key === 'directories') return { dataDir: root };
    if (key === 'userSettings')
      return { guestDashboard: true, timeZone: 'UTC', themeBase: 'light', themeColor: 'blue', experimental: { insecureCookie: false } };
    if (key === 'version') return 'fixture-1';
    if (key === 'architecture') return 'amd64';
    throw new Error('Unexpected configuration key');
  });
  const config = { get: configuration } as never;
  desktop = new DesktopPreferencesService(config);
  wallpaper = new DesktopWallpaperService(config, desktop);
  themes = new ThemeStoreService(config, { warn: () => undefined, error: () => undefined } as never);
  sounds = new ThemeSoundsService(config, { error: () => undefined } as never);
  const widgets = new WidgetLibraryService(config, {} as never, {} as never);
  source = new SettingsBackupSourceService(config, desktop, wallpaper, themes, sounds, widgets, new WidgetPlacesService(config, {} as never));
});
afterEach(async () => {
  expect(backupDiskActive()).toBe(false);
  expect(backupMaintenanceActive()).toBe(false);
  restore();
  await fs.rm(root, { recursive: true, force: true });
});

it('exports real settings, Home pins, wallpaper and colours without visiting or stopping Docker apps', async () => {
  const image = await wallpaper.upload(7, png);
  await desktop.write(7, {
    ...DEFAULT_DESKTOP_PREFERENCES,
    serverName: 'Saved private dashboard',
    workspace: { ...DEFAULT_DESKTOP_PREFERENCES.workspace, pinnedApps: ['jellyfin:fixture'] },
    wallpaperMode: 'custom',
    appearance: { ...DEFAULT_DESKTOP_PREFERENCES.appearance, wallpaperImage: image.hash, dockPins: ['jellyfin:fixture'] },
  });
  await fs.mkdir(path.join(root, 'app-data'), { mode: 0o700 });
  await fs.writeFile(path.join(root, 'app-data', 'media'), 'media is not a settings backup');
  const progress: SettingsBackupSourceProgress[] = [];
  const result = await source.write({ ...options(), progress: (value) => progress.push(value) });
  expect(result.verifiedContents.map((part) => part.kind)).toEqual(['settings', 'dashboard', 'wallpapers', 'themes']);
  expect(progress.at(-1)).toEqual({ stage: 'complete', completedBytes: result.bytes, totalBytes: result.bytes });
  const bytes = await fs.readFile(options().destination);
  expect(bytes.includes(Buffer.from('Saved private dashboard'))).toBe(false);
  expect(bytes.includes(Buffer.from('media is not a settings backup'))).toBe(false);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(result.sha256);
  expect((await fs.readdir(root)).some((name) => name.startsWith('.settings-source-'))).toBe(false);
  stabilizeExistingDarwinFixtures(root);
  const review = await openSettingsBackupReview({
    source: options().destination,
    directory: path.join(root, 'review'),
    passphrase,
    signal: options().signal,
    inspect: source.inspectors(passphrase, root),
  });
  try {
    await review.withSelection(
      { version: 1, reviewId: review.summary.reviewId, archiveSha256: result.sha256, contents: result.selection },
      async ({ parts }) => {
        expect(parts.find(({ part }) => part.kind === 'settings')?.payload?.server).toEqual({
          guestDashboard: true,
          timeZone: 'UTC',
          experimental_insecureCookie: false,
        });
        expect(parts.find(({ part }) => part.kind === 'dashboard')?.payload?.desktop.workspace?.pinnedApps).toEqual(['jellyfin:fixture']);
        for (const { part } of parts) {
          if (part.kind !== 'wallpapers' && part.kind !== 'themes') continue;
          const payload = await readSettingsAssetPart({ ...part, kind: part.kind, directory: root, passphrase, signal: options().signal });
          if (part.kind === 'wallpapers') expect(payload.assets[0]?.data.equals(png)).toBe(true);
          else expect(payload).toMatchObject({ desktop: { preset: DEFAULT_DESKTOP_PREFERENCES.preset }, assets: [] });
        }
      },
    );
  } finally {
    await review.dispose();
  }
  expect(await fs.readFile(path.join(root, 'app-data', 'media'), 'utf8')).toBe('media is not a settings backup');
});

it('reads and exports only selected sections and does not inspect unselected asset storage', async () => {
  vi.spyOn(wallpaper, 'read').mockRejectedValue(new Error('Unselected wallpapers must not be read'));
  const result = await source.write({
    ...options(),
    selection: { version: 1, settings: false, dashboard: true, wallpapers: false, themes: false, timeMachine: [] },
  });
  expect(result.verifiedContents.map((part) => part.kind)).toEqual(['dashboard']);
  expect(configuration.mock.calls.some(([key]) => key === 'userSettings')).toBe(false);
});

it('rejects a changed session, empty selections and cancellation before creating an archive', async () => {
  recheck.mockRejectedValueOnce(new Error('Signed out'));
  await expect(source.write(options())).rejects.toThrow();
  await expect(
    source.write({ ...options(), selection: { version: 1, settings: false, dashboard: false, wallpapers: false, themes: false, timeMachine: [] } }),
  ).rejects.toThrow();
  const abort = new AbortController();
  abort.abort();
  await expect(source.write({ ...options(), signal: abort.signal })).rejects.toThrow();
  expect(await fs.readdir(root)).toEqual([]);
});

it('refuses malformed or future desktop state instead of silently backing up default preferences', async () => {
  await fs.mkdir(path.join(root, 'state', 'desktop'), { recursive: true, mode: 0o700 });
  const file = path.join(root, 'state', 'desktop', '7.json');
  for (const data of ['invalid json', JSON.stringify({ ...DEFAULT_DESKTOP_PREFERENCES, schemaVersion: 99 })]) {
    await fs.writeFile(file, data, { mode: 0o600 });
    await expect(source.write(options())).rejects.toThrow();
    await expect(fs.stat(options().destination)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(file, 'utf8')).toBe(data);
  }
});

it('does not overwrite a saved archive', async () => {
  await fs.writeFile(options().destination, 'saved recovery archive', { mode: 0o600 });
  await expect(source.write(options())).rejects.toThrow();
  expect(await fs.readFile(options().destination, 'utf8')).toBe('saved recovery archive');
  expect((await fs.readdir(root)).sort()).toEqual(['saved.orbis-settings']);
});

it('backs up everything else and says so when nobody can tell which themes are installed', async () => {
  await themes.install(folder('hills'), 'file');
  await fs.writeFile(path.join(root, 'state/themes/withdrawals.json'), 'damaged');
  const leftOut = vi.fn();
  const { verifiedContents } = await source.write({ ...options(), leftOut });
  expect(verifiedContents.map(({ kind }) => kind)).toEqual(['settings', 'dashboard', 'wallpapers']);
  expect(leftOut).toHaveBeenCalledExactlyOnceWith([expect.stringMatching(/^Themes are not in this backup\. Orbis cannot read/)]);
  const selection = { ...defaultSettingsBackupSelection(), settings: false, dashboard: false, wallpapers: false };
  await expect(source.write({ ...options(), destination: path.join(root, 'themes.orbis-settings'), selection, leftOut })).rejects.toThrow();
  expect(leftOut).toHaveBeenCalledTimes(2);
});

it('counts own sounds with the themes', async () => {
  await sounds.put(7, 'window.open', 'Open.wav', wav(1));
  const { verifiedContents } = await source.write(options());
  expect(verifiedContents.map(({ kind }) => kind)).toEqual(['settings', 'dashboard', 'wallpapers', 'themes']);
  expect(verifiedContents.at(-1)?.items).toBeGreaterThan(0);
});

it('names a theme whose files are damaged', async () => {
  await themes.install(folder('hills'), 'file');
  await themes.install(folder('lake'), 'file');
  const [hills] = (await themes.installed()).themes;
  await fs.appendFile(path.join(root, `state/themes/packs/${hills?.digest}.orbis`), 'x');
  const leftOut = vi.fn();
  const { verifiedContents } = await source.write({ ...options(), leftOut });
  expect(verifiedContents.find(({ kind }) => kind === 'themes')).toBeDefined();
  expect(leftOut).toHaveBeenCalledExactlyOnceWith([
    expect.stringContaining('Theme hills 1.0.0 is not in this backup, because its files are damaged.'),
  ]);
});
