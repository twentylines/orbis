import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Request } from 'express';
import httpRequest from 'supertest';
import { builtInPalettes } from '@runtipi/common/schemas/colour-palette';
import { defaultSettingsBackupSelection } from '@runtipi/common/schemas/settings-backup';
import { ConfigurationService, runtimeUserSettingsSchema } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AuthGuard } from '../auth/auth.guard';
import { backupMaintenanceActive, setResetRecoveryRequired, setSettingsRestoreRecoveryRequired } from '@/common/backup-maintenance';
import { DesktopPreferencesService, DEFAULT_DESKTOP_PREFERENCES } from '../desktop-preferences/desktop-preferences.service';
import { DesktopWallpaperService } from '../desktop-preferences/desktop-wallpaper.service';
import { ThemeSoundsService } from '../themes/theme-sounds.service';
import { ThemeStoreService } from '../themes/theme-store.service';
import { ogg, wav } from '../themes/__tests__/sound.fixture';
import { exportWidgets } from '../widgets/widget-export';
import { digestOf, WidgetLibraryService } from '../widgets/widget-library.service';
import { WidgetPlacesService } from '../widgets/widget-places.service';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { canonicalJson, sha256Hex } from '@/common/values';
import { folder, replacing } from '../themes/__tests__/theme-package.fixture';
import { writePackage } from '../themes/theme-files';
import { writeRetiredThemesPart } from './retired-themes.fixture';
import { exportSettingsBundle } from './settings-backup-format';
import * as jsonParts from './settings-backup-json-parts';
import { SettingsBackupSourceService } from './settings-backup-source.service';
import { SettingsBackupImportsService } from './settings-backup-imports.service';
import { SettingsBackupApplyService } from './settings-backup-apply.service';
import { SettingsBackupTransaction } from './settings-backup-transaction';
import { finishSettingsRestore } from './settings-restore-startup';
import { SettingsBackupImportsController } from './settings-backup-imports.controller';
import { SettingsBackupApplyController } from './settings-backup-apply.controller';
import { stabilizeDarwinFixtureCreation, stabilizeExistingDarwinFixtures } from './darwin-files.fixture';

// Each of these encrypts, writes and syncs a whole restore.
vi.setConfig({ testTimeout: 30_000 });

let root: string;
let restore: () => void;
let config: ConfigurationService;
let desktop: DesktopPreferencesService;
let wallpapers: DesktopWallpaperService;
let source: SettingsBackupSourceService;
let imports: SettingsBackupImportsService;
let apply: SettingsBackupApplyService;
let themes: ThemeStoreService;
let sounds: ThemeSoundsService;
let widgets: WidgetLibraryService;
let places: WidgetPlacesService;
let app: INestApplication | undefined;
const request = {} as never;
const credentials = { password: 'fixture account proof' };
const passphrase = 'fixture archive passphrase';
const actor = { userId: 7, sessionBinding: 'a'.repeat(64), securityBinding: 'b'.repeat(64) };
const auth = { operatorActionContext: async () => actor, verifySensitiveAction: async () => undefined };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const signal = new AbortController().signal;
const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
const build = () => new SettingsBackupApplyService(config, auth as never, imports, desktop, themes, sounds, widgets, places);
const runtime = () => ({
  advancedSettings: false,
  allowAutoThemes: true,
  appDataPath: '/fixture/apps',
  appsRepoUrl: 'https://example.test/apps',
  demoMode: false,
  dnsIp: '9.9.9.9',
  domain: '',
  eventsTimeout: 5,
  forwardAuthUrl: 'http://orbis.test',
  guestDashboard: false,
  internalIp: '127.0.0.1',
  listenIp: '127.0.0.1',
  localDomain: 'orbis.local',
  logLevel: 'info',
  maxBackups: 0,
  persistTraefikConfig: false,
  port: 80,
  postgresPort: 5432,
  sslPort: 443,
  timeZone: 'UTC',
  themeBase: 'light',
  themeColor: 'blue',
  experimental: { insecureCookie: false },
});

beforeEach(async () => {
  if (!process.env.TMPDIR) throw new Error('Project-scoped TMPDIR required');
  root = await fs.realpath(await fs.mkdtemp(path.join(process.env.TMPDIR, 'settings-apply-')));
  restore = stabilizeDarwinFixtureCreation(() => root);
  for (const directory of ['state', 'exports']) await fs.mkdir(path.join(root, directory), { mode: 0o700 });
  await fs.writeFile(path.join(root, 'state/settings.json'), JSON.stringify({ timeZone: 'UTC', guestDashboard: false }), { mode: 0o600 });
  config = Object.assign(Object.create(ConfigurationService.prototype), {
    config: {
      directories: { dataDir: root, appDir: path.resolve(import.meta.dirname, '../../..') },
      jwtSecret: 'fixture server key',
      userSettings: runtimeUserSettingsSchema.assert(runtime()),
      version: 'fixture',
      architecture: 'amd64',
    },
  });
  desktop = new DesktopPreferencesService(config);
  wallpapers = new DesktopWallpaperService(config, desktop);
  themes = new ThemeStoreService(config, { warn: vi.fn(), error: vi.fn() } as never);
  sounds = new ThemeSoundsService(config, { error: vi.fn() } as never);
  widgets = new WidgetLibraryService(config, new EncryptionService(config), log as never);
  places = new WidgetPlacesService(config, log as never);
  source = new SettingsBackupSourceService(config, desktop, wallpapers, themes, sounds, widgets, places);
  imports = new SettingsBackupImportsService(config, auth as never, source);
  apply = build();
  setResetRecoveryRequired(false);
  setSettingsRestoreRecoveryRequired(false);
  stabilizeExistingDarwinFixtures(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  await apply.onModuleDestroy();
  await imports.onModuleDestroy();
  setSettingsRestoreRecoveryRequired(false);
  expect(backupMaintenanceActive()).toBe(false);
  restore();
  await fs.rm(root, { recursive: true, force: true });
});

it('uploads, reviews and selectively restores through real guarded HTTP routes', async () => {
  await desktop.write(7, {
    ...DEFAULT_DESKTOP_PREFERENCES,
    workspace: { ...DEFAULT_DESKTOP_PREFERENCES.workspace, pinnedApps: ['jellyfin:fixture'] },
  });
  await backup();
  await desktop.write(7, { ...DEFAULT_DESKTOP_PREFERENCES, serverName: 'Keep current name', preset: 'ocean' });
  const module = await Test.createTestingModule({
    controllers: [SettingsBackupImportsController, SettingsBackupApplyController],
    providers: [
      AuthGuard,
      { provide: LoggerService, useValue: { debug: vi.fn() } },
      { provide: SettingsBackupImportsService, useValue: imports },
      { provide: SettingsBackupApplyService, useValue: apply },
    ],
  }).compile();
  app = module.createNestApplication({ logger: false });
  app.use((req: Request, _res: unknown, next: () => void) => {
    if (req.headers.authorization === 'operator') {
      req.user = { id: 7, operator: true } as Request['user'];
      req.authMethod = 'session';
    }
    next();
  });
  await app.listen(0, '127.0.0.1');
  const server = app.getHttpServer();
  const base = '/system-backups/settings-bundles';
  const post = (url: string) =>
    httpRequest(server).post(url).set('Authorization', 'operator').set('Host', 'orbis.test').set('Origin', 'http://orbis.test');
  await httpRequest(server).get(`${base}/imports`).expect(401);
  await httpRequest(server).post(`${base}/imports`).set('Authorization', 'operator').send(credentials).expect(403);
  const created = await post(`${base}/imports`).send(credentials).expect(201);
  const bytes = await fs.readFile(path.join(root, 'exports/saved.orbis-settings'));
  await httpRequest(server)
    .put(`${base}/imports/${created.body.id}/file`)
    .set('Authorization', 'operator')
    .set('Host', 'orbis.test')
    .set('Origin', 'http://orbis.test')
    .set('Content-Type', 'application/octet-stream')
    .send(bytes)
    .expect(200);
  await post(`${base}/imports/${created.body.id}/review`)
    .send({ ...credentials, passphrase })
    .expect(202);
  await vi.waitFor(async () => expect((await imports.list(7)).jobs.find((job) => job.id === created.body.id)?.status).toBe('reviewed'), {
    timeout: 10_000,
  });
  const listed = await httpRequest(server).get(`${base}/imports`).set('Authorization', 'operator').expect(200);
  const inspected = listed.body.jobs[0].review;
  expect(inspected.contents.map((item: { kind: string }) => item.kind)).toEqual(['settings', 'dashboard', 'wallpapers', 'themes']);
  const selection = {
    version: 1,
    reviewId: inspected.reviewId,
    archiveSha256: inspected.archiveSha256,
    contents: { version: 1, settings: false, dashboard: true, wallpapers: false, themes: false, timeMachine: [] },
  };
  const accepted = await post(`${base}/imports/${created.body.id}/restore`)
    .send({ ...credentials, passphrase, selection })
    .expect(202);
  expect(accepted.headers['cache-control']).toBe('no-store');
  expect((await terminal(accepted.body.id))?.status).toBe('succeeded');
  expect(await desktop.read(7)).toMatchObject({ serverName: 'Keep current name', preset: 'ocean', workspace: { pinnedApps: ['jellyfin:fixture'] } });
  const status = await httpRequest(server).get(`${base}/restores`).set('Authorization', 'operator').expect(200);
  expect(status.body.job.status).toBe('succeeded');
  await post(`${base}/imports/${created.body.id}/restore`)
    .send({ ...credentials, passphrase, selection })
    .expect(409);
});
async function backup() {
  await source.write({
    ownerId: 7,
    recheck: async () => undefined,
    selection: defaultSettingsBackupSelection(),
    passphrase,
    directory: path.join(root, 'exports'),
    destination: path.join(root, 'exports/saved.orbis-settings'),
    signal,
  });
}
async function review() {
  const bytes = await fs.readFile(path.join(root, 'exports/saved.orbis-settings'));
  const job = await imports.create(7, request, credentials);
  await imports.upload(job.id, 7, Readable.from([bytes]), String(bytes.length), signal);
  const accepted = await imports.review(job.id, 7, request, credentials, passphrase);
  await accepted.start;
  const verified = (await imports.list(7)).jobs.find((value) => value.id === job.id)?.review;
  if (!verified) throw new Error('Expected an actually verified backup');
  return {
    importId: job.id,
    selection: { version: 1, reviewId: verified.reviewId, archiveSha256: verified.archiveSha256, contents: verified.available },
  };
}
async function terminal(id: string) {
  await vi.waitFor(
    async () => {
      expect(['succeeded', 'rolled-back', 'recovery-required']).toContain((await apply.status(7)).job?.status);
    },
    { timeout: 30_000 },
  );
  const result = (await apply.status(7)).job;
  expect(result?.id).toBe(id);
  return result;
}

it('keeps current settings when the operator is revoked during restore preparation', async () => {
  await backup();
  const checked = await review();
  const before = await fs.readFile(path.join(root, 'state/settings.json'));
  const saved = await fs.readFile(path.join(root, 'exports/saved.orbis-settings'));
  const original = SettingsBackupTransaction.prototype.prepare;
  const prepared = vi.spyOn(SettingsBackupTransaction.prototype, 'prepare').mockImplementation(async function (
    this: SettingsBackupTransaction,
    ...input
  ) {
    await original.apply(this, input);
    vi.spyOn(auth, 'operatorActionContext').mockRejectedValue(new Error('Operator session revoked.'));
  });
  const promote = vi.spyOn(SettingsBackupTransaction.prototype, 'applyFiles');
  const startedCleanup = Promise.withResolvers<void>();
  const finishCleanup = Promise.withResolvers<void>();
  const removeDirectory = fs.rmdir.bind(fs);
  vi.spyOn(fs, 'rmdir').mockImplementation(async (directory) => {
    if (path.basename(String(directory)).startsWith('inputs-')) {
      startedCleanup.resolve();
      await finishCleanup.promise;
    }
    return removeDirectory(directory);
  });
  try {
    const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
    accepted.start();
    await startedCleanup.promise;
    const readJournal = Promise.withResolvers<void>();
    const transactionActive = SettingsBackupTransaction.active.bind(SettingsBackupTransaction);
    vi.spyOn(SettingsBackupTransaction, 'active').mockImplementation(async (dataDir) => {
      const transaction = await transactionActive(dataDir);
      readJournal.resolve();
      return transaction;
    });
    let reported = false;
    const response = apply.status(7).finally(() => {
      reported = true;
    });
    await readJournal.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reported).toBe(false);
    expect(backupMaintenanceActive()).toBe(true);
    finishCleanup.resolve();
    expect((await response).job).toMatchObject({ id: accepted.job.id, status: 'rolled-back' });
    expect(prepared).toHaveBeenCalledOnce();
    expect(promote).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(root, 'state/settings.json'))).toEqual(before);
    expect(await fs.readFile(path.join(root, 'exports/saved.orbis-settings'))).toEqual(saved);
    expect(backupMaintenanceActive()).toBe(false);
  } finally {
    finishCleanup.resolve();
    vi.restoreAllMocks();
  }
});

it('restores selected real settings, pins, wallpaper and colours without modifying saved archives or Docker data', async () => {
  const uploaded = await wallpapers.upload(7, png);
  await desktop.write(7, {
    ...DEFAULT_DESKTOP_PREFERENCES,
    serverName: 'Saved dashboard',
    workspace: { ...DEFAULT_DESKTOP_PREFERENCES.workspace, pinnedApps: ['jellyfin:fixture'] },
    appearance: { ...DEFAULT_DESKTOP_PREFERENCES.appearance, wallpaperImage: uploaded.hash, dockPins: ['jellyfin:fixture'] },
    wallpaperMode: 'custom',
  });
  await backup();
  const preserved = await fs.readFile(path.join(root, 'exports/saved.orbis-settings'));
  await fs.mkdir(path.join(root, 'app-data'), { mode: 0o700 });
  await fs.writeFile(path.join(root, 'app-data/media'), 'unchanged media');
  await desktop.write(7, { ...DEFAULT_DESKTOP_PREFERENCES, serverName: 'Later dashboard', preset: 'ocean' });
  await config.adoptRestoredUserSettingsRuntime({ ...runtime(), timeZone: 'Europe/London' });
  await fs.writeFile(path.join(root, 'state/settings.json'), JSON.stringify({ timeZone: 'Europe/London', guestDashboard: true }), { mode: 0o600 });
  stabilizeExistingDarwinFixtures(root);
  const checked = await review();
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  accepted.start();
  expect((await terminal(accepted.job.id))?.status).toBe('succeeded');
  expect(await desktop.read(7)).toMatchObject({
    serverName: 'Saved dashboard',
    workspace: { pinnedApps: ['jellyfin:fixture'] },
    appearance: { dockPins: ['jellyfin:fixture'] },
  });
  expect((await wallpapers.read(7, uploaded.hash)).data.equals(png)).toBe(true);
  expect(config.get('userSettings').timeZone).toBe('UTC');
  expect(await fs.readFile(path.join(root, 'exports/saved.orbis-settings'))).toEqual(preserved);
  expect(await fs.readFile(path.join(root, 'app-data/media'), 'utf8')).toBe('unchanged media');
  expect((await imports.list(7)).jobs.find((value) => value.id === checked.importId)?.status).toBe('consumed');
});

it('restores nothing when the own presets of both do not fit, and says which ones', async () => {
  const presets = (count: number, name: string) =>
    Array.from({ length: count }, (_, index) => ({
      id: `${name}-${index}`,
      name: `${name} ${index}`,
      base: 'frost' as const,
      wallpaper: 'frost' as const,
      ...builtInPalettes('frost'),
    }));
  await desktop.write(7, { ...DEFAULT_DESKTOP_PREFERENCES, colours: { chosen: null, presets: presets(12, 'saved') } });
  await backup();
  const now = { ...DEFAULT_DESKTOP_PREFERENCES, serverName: 'Later', colours: { chosen: null, presets: presets(14, 'later') } };
  await desktop.write(7, now);
  stabilizeExistingDarwinFixtures(root);
  const checked = await review();
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  accepted.start();
  expect(await terminal(accepted.job.id)).toMatchObject({
    status: 'rolled-back',
    notes: ['There is no room for later 12, later 13. You can keep up to 24 own presets. Delete 2 first. Nothing was changed.'],
  });
  expect(await desktop.read(7)).toMatchObject({ serverName: 'Later', colours: now.colours });
});

it('restores a backup from a release with theme packs and skips only the old packs', async () => {
  const dashboard = { ...DEFAULT_DESKTOP_PREFERENCES.workspace, pinnedApps: ['jellyfin:fixture'] };
  const work = path.join(root, 'work');
  await fs.mkdir(work, { mode: 0o700 });
  await exportSettingsBundle({
    directory: path.join(work, 'package'),
    destination: path.join(root, 'exports/saved.orbis-settings'),
    id: '00000000-0000-4000-8000-000000000001',
    createdAt: '2026-10-01T00:00:00.000Z',
    orbisVersion: '0.9.14',
    passphrase,
    signal,
    parts: [
      await jsonParts.writeSettingsJsonPart({
        kind: 'dashboard',
        value: { version: 1, desktop: { workspace: dashboard } },
        destination: path.join(work, 'dashboard.orbis'),
        passphrase,
        signal,
      }),
      await writeRetiredThemesPart(path.join(work, 'themes.orbis'), passphrase, { preset: 'ocean', mode: 'dark' }),
    ],
  });
  stabilizeExistingDarwinFixtures(root);
  const checked = await review();
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  accepted.start();
  expect((await terminal(accepted.job.id))?.status).toBe('succeeded');
  expect(await desktop.read(7)).toMatchObject({ preset: 'ocean', mode: 'dark', workspace: { pinnedApps: ['jellyfin:fixture'] } });
  expect((await fs.readdir(path.join(root, 'state'))).sort()).toEqual(['desktop', 'settings.json']);
});

it('restores installed themes with the choice of this account', async () => {
  // Together they do not fit into one piece of the backup.
  const picture = Buffer.concat([png, Buffer.alloc(5 * 1024 ** 2, 7)]);
  const large = folder('lake', '1.0.0', { 'assets/large.png': picture, 'theme.css': '[part="wallpaper"] { background: url(assets/large.png) }' });
  await themes.install(folder('hills', '1.0.0'), 'file');
  await themes.install(large, 'file');
  await themes.install(folder('sea', '1.0.0'), 'file');
  await themes.choose(7, { theme: 'lake', mode: 'dark' });
  await themes.choose(9, { theme: 'sea' });
  await backup();
  await themes.remove('hills');
  await themes.remove('lake');
  await themes.install(folder('sea', '2.0.0'), 'file', await replacing(themes, 'sea'));
  await themes.install(folder('extra'), 'file');
  await themes.choose(7, { theme: 'extra' });
  await themes.choose(9, { theme: 'sea' });
  stabilizeExistingDarwinFixtures(root);
  const checked = await review();
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  accepted.start();
  expect((await terminal(accepted.job.id))?.status).toBe('succeeded');
  expect((await themes.installed()).themes.map(({ id, version }) => `${id} ${version}`)).toEqual([
    'extra 1.0.0',
    'hills 1.0.0',
    'lake 1.0.0',
    'sea 2.0.0',
  ]);
  const mine = await themes.current(7);
  expect(mine).toMatchObject({ theme: 'lake', mode: 'dark', look: { id: 'lake' } });
  const digest = mine.look?.url.split('/')[4] ?? '';
  expect((await themes.file(digest, 'assets/large.png', true))?.bytes.equals(picture)).toBe(true);
  expect((await themes.current(9)).theme).toBe('sea');
});

async function restoreThemes() {
  stabilizeExistingDarwinFixtures(root);
  const checked = await review();
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  accepted.start();
  const job = await terminal(accepted.job.id);
  expect(job?.status).toBe('succeeded');
  return job;
}

it('keeps the look that Sentinel reset while a restore without a theme was cut short', async () => {
  await themes.install(folder('hills'), 'file');
  await backup();
  await themes.choose(7, { theme: 'hills' });
  await fs.writeFile(path.join(root, 'state/themes/sign-in.json'), '{"theme":"hills"}', { mode: 0o600 });
  stabilizeExistingDarwinFixtures(root);
  const checked = await review();
  vi.spyOn(SettingsBackupTransaction.prototype, 'complete').mockImplementation(async () => {
    for (const name of ['accounts/7.json', 'sign-in.json']) await fs.rm(path.join(root, 'state/themes', name), { force: true });
    throw new Error('The power is gone.');
  });
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  accepted.start();
  expect((await terminal(accepted.job.id))?.status).toBe('rolled-back');
  expect(await themes.current(7)).toEqual({ theme: null, mode: null, scheme: null, look: null });
});

it('restores a list that got damaged meanwhile without losing the themes of this server', async () => {
  await themes.install(folder('hills'), 'file');
  await backup();
  await themes.install(folder('own'), 'file');
  await fs.writeFile(path.join(root, 'state/themes/installed.json'), 'damaged');
  expect((await restoreThemes())?.notes).toBeUndefined();
  expect((await themes.installed()).themes.map(({ id }) => id)).toEqual(['hills', 'own']);
});

it('brings a theme back only for the people who chose it, not for those who had it before it was removed', async () => {
  await themes.install(folder('hills'), 'file');
  await themes.choose(7, { theme: 'hills' });
  await backup();
  await themes.remove('hills');
  // A removal that a power cut interrupted leaves this behind.
  const left = path.join(root, 'state/themes/accounts/8.json');
  await fs.writeFile(left, '{"theme":"hills","mode":null,"scheme":null}', { mode: 0o600 });
  await restoreThemes();
  expect((await themes.current(7)).look?.id).toBe('hills');
  expect((await themes.current(8)).look).toBeNull();
  await expect(fs.stat(left)).rejects.toThrow('ENOENT');
});

it('never replaces a theme that was worked on here, and says so', async () => {
  await themes.install(folder('hills'), 'file');
  await themes.choose(7, { theme: 'hills' });
  await backup();
  const own = folder('hills', '1.0.0', { 'theme.css': '[part="wallpaper"] { opacity: 0.5 }' });
  await themes.install(own, 'file', await replacing(themes));
  expect((await restoreThemes())?.notes).toEqual([
    'Theme hills 1.0.0 was left out. Version 1.0.0, which was installed here from a file, stays. Remove it and restore again to get the one from the backup.',
    expect.stringContaining('your account stayed the same'),
  ]);
  await themes.install(folder('lake'), 'file');
  const digest = sha256Hex(writePackage(own).bytes);
  expect((await themes.installed()).themes[0]?.digest).toBe(digest);
  expect((await themes.current(7)).look?.url).toContain(digest);
});

it('changes and clears no themes while a restore still has to be taken back', async () => {
  await themes.install(folder('hills'), 'catalogue');
  await themes.choose(7, { theme: 'hills' });
  const state = path.join(root, 'state/themes');
  const identity = { importId: '00000000-0000-4000-8000-000000000001', reviewId: '00000000-0000-4000-8000-000000000002' };
  const transaction = await SettingsBackupTransaction.reserve({ dataDir: root, ownerId: 7, ...identity, archiveSha256: 'a'.repeat(64) });
  await transaction.prepare([{ relative: 'themes/installed.json', data: Buffer.from('{"version":1,"themes":[]}') }], signal);
  await transaction.applyFiles(signal);
  const packs = await fs.readdir(path.join(state, 'packs'));
  const started = new ThemeStoreService(config, { warn: vi.fn(), error: vi.fn() } as never);
  await started.onApplicationBootstrap();
  await expect(started.heed({ key: 'k', issue: 1, withdrawn: [] })).rejects.toThrow('still has to be taken back');
  await expect(started.install(folder('lake'), 'file')).rejects.toThrow('choose Roll back');
  expect(await fs.readdir(path.join(state, 'packs'))).toEqual(packs);
  await finishSettingsRestore(root);
  await started.heed({ key: 'k', issue: 1, withdrawn: [] });
  expect((await started.current(7)).look?.id).toBe('hills');
});

it('restores the own sounds of this account and nobody else, beside those that were chosen since', async () => {
  const large = Buffer.concat([wav(1), Buffer.alloc(5 * 1024 ** 2 - wav(1).length)]);
  await sounds.put(7, 'window.open', 'Open.wav', large);
  await sounds.put(7, 'window.close', 'Close.ogg', ogg(1));
  await sounds.put(9, 'window.open', 'Private.wav', wav(2));
  await backup();
  await fs.rm(path.join(root, 'state/themes/sounds'), { recursive: true });
  await sounds.put(7, 'window.close', 'Later.wav', wav(3));
  await sounds.put(7, 'control', 'Click.wav', wav(0.1));
  expect((await restoreThemes())?.notes).toBeUndefined();
  const mine = await sounds.list(7);
  expect(Object.fromEntries(Object.entries(mine).map(([event, { name }]) => [event, name]))).toEqual({
    control: 'Click.wav',
    'window.close': 'Close.ogg',
    'window.open': 'Open.wav',
  });
  expect((await sounds.read(7, mine['window.open']?.digest ?? '')).bytes.equals(large)).toBe(true);
  expect(await sounds.list(9)).toEqual({});
});

it('restores no themes while it is unknown what was withdrawn, and says so', async () => {
  await themes.install(folder('hills'), 'file');
  await backup();
  const record = path.join(root, 'state/themes/withdrawals.json');
  await fs.writeFile(record, 'damaged');
  expect((await restoreThemes())?.notes).toEqual([expect.stringMatching(/^Themes were not restored\. Orbis cannot read/)]);
  expect(await fs.readFile(record, 'utf8')).toBe('damaged');
});

it('asks what the store withdrew, also for a theme that was removed since', async () => {
  await themes.install(folder('hills'), 'catalogue');
  await themes.choose(7, { theme: 'hills' });
  await backup();
  await themes.remove('hills');
  await themes.heed({ key: 'k', issue: 2, withdrawn: [{ id: 'hills', reason: 'Harmful.' }] });
  await restoreThemes();
  expect(await themes.current(7)).toMatchObject({ look: null, problem: { reason: 'It was withdrawn: Harmful.' } });
});

it('keeps a theme withdrawn that was withdrawn after the backup', async () => {
  await themes.install(folder('hills'), 'catalogue');
  await themes.choose(7, { theme: 'hills' });
  await backup();
  await themes.withdraw('hills', 'It hides a button.');
  await restoreThemes();
  expect(await themes.current(7)).toMatchObject({ look: null, problem: { reason: 'It was withdrawn: It hides a button.' } });
});

it('leaves out a theme that this Orbis would not install, and restores the rest', async () => {
  await themes.install(folder('hills'), 'file');
  await themes.install(folder('lake'), 'file');
  await themes.choose(7, { theme: 'lake' });
  await themes.choose(8, { theme: 'hills' });
  const [hills] = (await themes.installed()).themes;
  const refused = writePackage(folder('hills', '1.0.0', { 'theme.css': '@import "https://example.com/a.css";' })).bytes;
  const digest = sha256Hex(refused);
  const list = path.join(root, 'state/themes/installed.json');
  await fs.writeFile(path.join(root, `state/themes/packs/${digest}.orbis`), refused, { mode: 0o600 });
  await fs.writeFile(
    list,
    (await fs.readFile(list, 'utf8')).replace(String(hills?.digest), digest).replace(`"bytes":${hills?.bytes}`, `"bytes":${refused.length}`),
  );
  expect(await themes.current(8)).toMatchObject({ look: null, problem: { reason: expect.stringContaining('does not pass the check') } });
  await backup();
  await themes.remove('hills');
  await themes.remove('lake');
  expect((await restoreThemes())?.notes).toEqual([expect.stringMatching(/^Theme hills 1\.0\.0 was left out\. @import is not allowed\./)]);
  expect((await themes.installed()).themes.map(({ id }) => id)).toEqual(['lake']);
  expect((await themes.current(7)).look?.id).toBe('lake');
  expect(await themes.current(8)).toMatchObject({ theme: null, look: null });
});

it('takes the themes back together with everything else when a restore cannot finish', async () => {
  await themes.install(folder('hills'), 'file');
  await themes.choose(7, { theme: 'hills' });
  await backup();
  await themes.remove('hills');
  await themes.install(folder('sea'), 'file');
  await themes.choose(7, { theme: 'sea' });
  stabilizeExistingDarwinFixtures(root);
  const checked = await review();
  vi.spyOn(SettingsBackupTransaction.prototype, 'complete').mockRejectedValue(new Error('The power is gone.'));
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  accepted.start();
  expect((await terminal(accepted.job.id))?.status).toBe('rolled-back');
  expect((await themes.installed()).themes.map(({ id }) => id)).toEqual(['sea']);
  expect((await themes.current(7)).look?.id).toBe('sea');
});

const price = '<part name="value" value="{own.price}"/>';
const widgetFiles = (id: string, template = price, change: object = {}) =>
  Object.fromEntries(
    Object.entries({
      'widget.json': JSON.stringify({
        api: 1,
        id,
        name: id,
        version: '1.0.0',
        icon: 'power',
        sizes: ['small'],
        source: {
          address: 'https://api.example.com/rate',
          every: 60,
          secret: { label: 'API key', header: 'X-Key' },
          values: { price: { type: 'number', from: 'price' } },
        },
        ...change,
      }),
      'template.html': template,
    }).map(([name, text]) => [name, Buffer.from(text)]),
  );
async function addWidget(id: string, secret: string, template?: string) {
  const saved = await widgets.saveDraft(widgetFiles(id, template), 'person');
  if (!saved.saved) throw new Error('Expected a saved draft');
  await widgets.approve(id, saved.digest, { secret }, async () => []);
}
const place = (...ids: string[]) => ({ widgets: ids.map((widget, at) => ({ key: `fixture0${at}`, widget, size: 'small' as const })), order: [] });
const put = async (userId: number, content: object) => places.save(userId, 'home', content, (await places.read(userId)).revisions.home);
const ownFile = (id: string) => path.join(root, `state/widgets/own/${id}.json`);
async function restoreDashboard() {
  stabilizeExistingDarwinFixtures(root);
  const checked = await review();
  checked.selection.contents = { version: 1, settings: false, dashboard: true, wallpapers: false, themes: false, timeMachine: [] };
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  accepted.start();
  const { status, notes } = (await terminal(accepted.job.id)) ?? {};
  return { status, notes: notes ?? [] };
}

it('brings widgets and places back, and leaves the approval of an address to a person', async () => {
  await addWidget('rate', 'sk-very-secret');
  await widgets.saveDraft(widgetFiles('idea'), 'ai');
  const plain = await widgets.saveDraft(widgetFiles('plain', '<part name="clock"/>', { source: undefined }), 'person');
  await widgets.approve('plain', plain.saved ? plain.digest : '', {}, async () => []);
  await put(7, place('rate', 'clock'));
  await put(8, place('clock'));
  await backup();
  const review = (
    await source.write({
      ownerId: 7,
      recheck: async () => undefined,
      selection: defaultSettingsBackupSelection(),
      passphrase,
      directory: path.join(root, 'exports'),
      destination: path.join(root, 'exports/again.orbis-settings'),
      signal,
    })
  ).verifiedContents;
  expect(review.map(({ kind }) => kind)).toEqual(['settings', 'dashboard', 'wallpapers', 'themes']);
  await widgets.remove('rate');
  await widgets.remove('idea');
  await widgets.remove('plain');
  await addWidget('newer', 'sk-other-one');
  await put(7, place('newer'));
  expect(await restoreDashboard()).toEqual({
    status: 'succeeded',
    notes: ['These widgets read from an address, so they wait until you approve them again on Home, under Edit Home and Add: rate.'],
  });
  const list = await widgets.list(true);
  const found = (id: string) => list.find((entry) => entry.id === id);
  expect(found('rate')).toMatchObject({ draft: { ok: true, from: 'person' } });
  expect(found('rate')?.active).toBeUndefined();
  expect(found('plain')).toMatchObject({ active: { ok: true } });
  expect(found('idea')).toMatchObject({ draft: { ok: true, from: 'ai' } });
  expect(found('newer')?.active?.problem).toBeUndefined();
  expect(await fs.readFile(ownFile('rate'), 'utf8')).not.toContain('secret":{"salt');
  await expect(widgets.source('rate')).rejects.toThrow('waits as a draft');
  expect((await places.read(7)).places.home).toEqual(place('rate', 'clock'));
  expect((await places.read(8)).places.home).toEqual(place('clock'));
});

it('keeps the secret of a widget that is still the one in the backup', async () => {
  await addWidget('rate', 'sk-very-secret');
  await backup();
  expect(await restoreDashboard()).toEqual({ status: 'succeeded', notes: [] });
  expect((await widgets.source('rate'))?.secret?.()).toMatchObject({ value: 'sk-very-secret' });
});

it('never lets a backup approve an address, and loses neither the version in use nor the draft of a widget', async () => {
  await addWidget('rate', 'sk-very-secret');
  const approved = JSON.parse(await fs.readFile(ownFile('rate'), 'utf8'));
  await widgets.saveDraft(widgetFiles('rate', `<p>Next</p>${price}`), 'person');
  await backup();
  await widgets.remove('rate');
  expect((await restoreDashboard()).notes).toEqual([expect.stringContaining('approve them again on Home, under Edit Home and Add: rate')]);
  await expect(widgets.source('rate')).rejects.toThrow('was not approved on this server yet');
  await expect(widgets.content('rate')).rejects.toThrow('was not approved on this server yet');
  expect((await widgets.files('rate', 'active')).digest).toBe(approved.active.digest);
  expect((await widgets.files('rate', 'draft')).files['template.html']?.toString()).toBe(`<p>Next</p>${price}`);
});

it('leaves out one broken widget, and makes one that does not pass any more a draft', async () => {
  await addWidget('good', 'first-secret');
  await addWidget('old', 'other-secret');
  await widgets.saveDraft(widgetFiles('broken'), 'person');
  await widgets.saveDraft(widgetFiles('forged'), 'person');
  await put(7, place('good'));
  const packed = Object.fromEntries(
    Object.entries(widgetFiles('old', `${price}<script>alert(1)</script>`)).map(([name, bytes]) => [name, bytes.toString('base64')]),
  );
  await fs.writeFile(ownFile('old'), JSON.stringify({ version: 1, active: { files: packed, digest: sha256Hex(canonicalJson(packed)), at: 5 } }));
  await fs.writeFile(
    ownFile('broken'),
    '{"version":1,"draft":{"files":{"widget.json":"!!"},"digest":"' + 'a'.repeat(64) + '","from":"person","at":1}}',
  );
  const other = JSON.parse(await fs.readFile(ownFile('good'), 'utf8'));
  await fs.writeFile(ownFile('forged'), JSON.stringify(other));
  await backup();
  for (const id of ['good', 'old', 'broken', 'forged']) await widgets.remove(id);
  expect(await restoreDashboard()).toEqual({
    status: 'succeeded',
    notes: [
      'These widgets are damaged in the backup and were left out: broken, forged.',
      'These widgets read from an address, so they wait until you approve them again on Home, under Edit Home and Add: good.',
      'These widgets do not fit this version of Orbis and are drafts now: old.',
    ],
  });
  const list = (await widgets.list(true)).filter(({ builtin }) => !builtin);
  expect(list.map(({ id }) => id)).toEqual(['good', 'old']);
  expect(list[0]).toMatchObject({ draft: { ok: true } });
  expect(list[1]).toMatchObject({ draft: { ok: false, digest: digestOf(packed) } });
  expect(list[1]?.active).toBeUndefined();
});

it('carries what the published build does not know, where that build passes over it', async () => {
  const grid = { version: 1 as const, wide: { columns: 6 as const, tiles: [{ id: 'activity', x: 4 }] } };
  const workspace = { ...DEFAULT_DESKTOP_PREFERENCES.workspace, grid, desktopIcons: { since: 20 } };
  const json = vi.spyOn(jsonParts, 'writeSettingsJsonPart');
  await desktop.write(7, { ...DEFAULT_DESKTOP_PREFERENCES, workspace });
  await backup();
  const dashboard = json.mock.calls.map(([{ kind, value }]) => ({ kind, value })).find(({ kind }) => kind === 'dashboard');
  expect(dashboard?.value).toMatchObject({ desktop: { workspace: DEFAULT_DESKTOP_PREFERENCES.workspace } });
  expect(JSON.stringify(dashboard)).not.toMatch(/"grid"|desktopIcons/);
  const state = async () => (await exportWidgets({ library: widgets, places }, 7, { 'workspace.grid': grid }))?.state;
  // The published build knows only version 1, and takes the widgets away when it holds none.
  expect(await state()).toMatchObject({ formatVersion: 2, items: 0 });
  await desktop.write(7, DEFAULT_DESKTOP_PREFERENCES);
  await put(7, place('clock'));
  expect(await restoreDashboard()).toEqual({ status: 'succeeded', notes: [] });
  expect((await desktop.read(7)).workspace).toEqual(workspace);
  expect((await places.read(7)).places.home).toEqual(place('clock'));
  expect(await state()).toMatchObject({ formatVersion: 1, items: 1 });
});

it('clears an arrangement that the backup does not have, and takes that back when a restore cannot finish', async () => {
  await backup();
  const workspace = { ...DEFAULT_DESKTOP_PREFERENCES.workspace, desktopIcons: { since: 20 } };
  await desktop.write(7, { ...DEFAULT_DESKTOP_PREFERENCES, workspace });
  const complete = vi.spyOn(SettingsBackupTransaction.prototype, 'complete').mockRejectedValue(new Error('The power is gone.'));
  expect((await restoreDashboard()).status).toBe('rolled-back');
  expect((await desktop.read(7)).workspace).toEqual(workspace);
  complete.mockRestore();
  expect((await restoreDashboard()).status).toBe('succeeded');
  expect((await desktop.read(7)).workspace).toEqual(DEFAULT_DESKTOP_PREFERENCES.workspace);
});

it('leaves the widgets of this server alone when the backup has none', async () => {
  await backup();
  await addWidget('rate', 'sk-very-secret');
  await put(7, place('rate'));
  const before = await fs.readFile(ownFile('rate'));
  expect(await restoreDashboard()).toEqual({ status: 'succeeded', notes: [] });
  expect(await fs.readFile(ownFile('rate'))).toEqual(before);
});

it('takes widgets back together with everything else when a restore cannot finish', async () => {
  await addWidget('rate', 'sk-very-secret');
  await backup();
  await addWidget('rate', 'sk-other-one', `<p>Now</p>${price}`);
  await put(7, place('rate', 'clock'));
  const changed = await fs.readFile(ownFile('rate'));
  vi.spyOn(SettingsBackupTransaction.prototype, 'complete').mockRejectedValue(new Error('The power is gone.'));
  expect((await restoreDashboard()).status).toBe('rolled-back');
  expect(await fs.readFile(ownFile('rate'))).toEqual(changed);
  expect((await places.read(7)).places.home).toEqual(place('rate', 'clock'));
});

it('narrows verified contents to dashboard only and preserves later server, theme and wallpaper choices', async () => {
  await desktop.write(7, {
    ...DEFAULT_DESKTOP_PREFERENCES,
    workspace: { ...DEFAULT_DESKTOP_PREFERENCES.workspace, pinnedApps: ['jellyfin:fixture'] },
  });
  await backup();
  await desktop.write(7, { ...DEFAULT_DESKTOP_PREFERENCES, serverName: 'Keep current name', preset: 'ocean' });
  const checked = await review();
  checked.selection.contents = { version: 1, settings: false, dashboard: true, wallpapers: false, themes: false, timeMachine: [] };
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  accepted.start();
  expect((await terminal(accepted.job.id))?.status).toBe('succeeded');
  expect(await desktop.read(7)).toMatchObject({ serverName: 'Keep current name', preset: 'ocean', workspace: { pinnedApps: ['jellyfin:fixture'] } });
});

it('rolls back both files and the runtime cache if committing the durable completion fails', async () => {
  await backup();
  await desktop.write(7, { ...DEFAULT_DESKTOP_PREFERENCES, serverName: 'Keep previous' });
  await config.adoptRestoredUserSettingsRuntime({ ...runtime(), timeZone: 'Europe/London' });
  await fs.writeFile(path.join(root, 'state/settings.json'), JSON.stringify({ timeZone: 'Europe/London' }), { mode: 0o600 });
  stabilizeExistingDarwinFixtures(root);
  const before = await fs.readFile(path.join(root, 'state/settings.json'));
  const checked = await review();
  const rename = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to).endsWith('/journal.json')) {
      const value = JSON.parse(await fs.readFile(from, 'utf8'));
      if (value.phase === 'complete') throw new Error('Simulated durable commit failure');
    }
    return rename(from, to);
  });
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  accepted.start();
  expect((await terminal(accepted.job.id))?.status).toBe('rolled-back');
  expect(await fs.readFile(path.join(root, 'state/settings.json'))).toEqual(before);
  expect((await desktop.read(7)).serverName).toBe('Keep previous');
  expect(config.get('userSettings').timeZone).toBe('Europe/London');
});

it('reopens an interrupted reservation as recovery-required and permits an authenticated rollback without replaying it', async () => {
  await backup();
  const checked = await review();
  const accepted = await apply.accept(checked.importId, 7, request, credentials, checked.selection, passphrase);
  await apply.onModuleDestroy();
  apply = build();
  expect((await apply.status(7)).job?.needsRecovery).toBe(true);
  await expect(apply.rollback(accepted.job.id, 8, request, credentials)).rejects.toThrow();
  expect((await apply.rollback(accepted.job.id, 7, request, credentials)).status).toBe('rolled-back');
  expect(backupMaintenanceActive()).toBe(false);
  accepted.start();
  expect((await apply.status(7)).job?.status).toBe('rolled-back');
});
