import { LoggerService } from '@/core/logger/logger.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { Test } from '@nestjs/testing';
import type { ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import { essentialFrameworkComponents, frameworkComponentIds, frameworkComponents } from '@runtipi/common/schemas/theme-framework-registry';
import { validateThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-validation';
import type { NextFunction, Request, Response as ExpressResponse } from 'express';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import supertest from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeFrameworkCatalogueController } from './theme-framework-catalogue.controller';
import { THEME_CATALOGUE_URL, ThemeFrameworkCatalogueService } from './theme-framework-catalogue.service';
import { ThemeFrameworkInstallController } from './theme-framework-install.controller';
import { ThemeFrameworkInstallService } from './theme-framework-install.service';
import { inspectFrameworkArchive, type CatalogueTheme } from './theme-framework-package';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const assetPath = 'assets/icons/sample.png';

function document(): ThemeFrameworkDocument {
  return {
    schema: 'orbis.theme-framework.v1',
    id: 'review-fixture',
    version: '1.2.3',
    name: 'Review fixture',
    settingsVersion: 1,
    requires: { api: 1, releases: ['v0.9.14', 'v0.9.15'] },
    supportsUiRevisions: [2, 1],
    components: frameworkComponentIds.map((id) => ({ id, variant: 'standard' })),
    tokens: {
      colours: {
        background: '#ffffff',
        surface: '#ffffff',
        ink: '#111111',
        muted: '#444444',
        accent: '#2255bb',
        danger: '#a01010',
        focus: '#2255bb',
      },
      typography: { family: 'system', baseSize: 16, scale: 1 },
      spacing: { unit: 4, gap: 16, inset: 16 },
      shape: { radius: 16, borderWidth: 1 },
      motion: { duration: 180, curve: 'standard' },
    },
    modes: [],
    tokenRules: [],
    tokenBindings: [],
    icons: [],
    assets: [{ id: 'sample', path: assetPath, kind: 'icon', mime: 'image/png', bytes: png.length, sha256: hash(png), width: 1, height: 1 }],
    settings: [],
    conditions: [],
    customisation: { hostControls: 'always', sections: [], presets: [] },
    layouts: (['phone', 'tablet', 'desktop'] as const).map((viewport) => ({
      viewport,
      columns: 1,
      nodes: essentialFrameworkComponents.map((component, order) => ({
        id: component,
        kind: 'core',
        component,
        slot: frameworkComponents[component].essentialSlots[0] ?? 'shell.header',
        parent: null,
        anchor: 'viewport.safe',
        order,
        placement: { kind: 'host' },
      })),
    })),
    sounds: [],
  };
}

function member(name: string, data = Buffer.alloc(0), kind = '0') {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write('0000644', 100);
  header.write('0000000', 108);
  header.write('0000000', 116);
  header.write(data.length.toString(8).padStart(11, '0'), 124);
  header.write('00000000000', 136);
  header.fill(32, 148, 156);
  header.write(kind, 156);
  header.write('ustar', 257);
  header.write('00', 263);
  header.write(
    header
      .reduce((sum, byte) => sum + byte, 0)
      .toString(8)
      .padStart(6, '0'),
    148,
  );
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

const manifest = (value: ThemeFrameworkDocument = document()) => member('theme.json', Buffer.from(JSON.stringify(value)));
const archive = (...members: Buffer[]) => gzipSync(Buffer.concat([...members, Buffer.alloc(1024)]));
const normal = () => archive(manifest(), member('assets/', undefined, '5'), member(assetPath, png));
const packageUrl = 'https://github.com/example/theme/releases/download/v1.2.3/example.tar.gz';
const zipUrl = 'https://github.com/example/theme/releases/download/v1.2.3/example.zip';
const assetUrl = 'https://release-assets.githubusercontent.com/github-production-release-asset/example';
const input = (bytes: Buffer): CatalogueTheme => ({
  id: 'review-fixture',
  version: '1.2.3',
  name: 'Review fixture',
  author: 'Test author',
  description: 'Test package',
  requires: { api: 1, releases: ['0.9.15', '0.9.14'] },
  supportsUiRevisions: [1, 2],
  repository: 'https://github.com/example/theme',
  package: { url: packageUrl, bytes: bytes.length, sha256: hash(bytes) },
});
const jsonCatalogue = (theme: CatalogueTheme) => Response.json({ schema: 'orbis.theme-framework-catalogue.v1', themes: [theme] });
const body = (bytes: Buffer) => new Response(new Uint8Array(bytes), { headers: { 'Content-Length': String(bytes.length) } });
const files = async () => (await fs.readdir(os.tmpdir())).sort();
const operator = { authMethod: 'session', user: { operator: true } } as never;

function zip(entries: { name: string; data: Buffer; deflate?: boolean; mode?: number; checksum?: number; localName?: string }[]) {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, data, deflate, mode, checksum = crc32(data), localName = name } of entries) {
    const filename = Buffer.from(name);
    const compressed = deflate ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    const localFilename = Buffer.from(localName);
    local.writeUInt16LE(localFilename.length, 26);
    files.push(local, localFilename, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x0314, 4);
    local.copy(central, 6, 4);
    central.writeUInt16LE(filename.length, 28);
    const attributes = mode ?? (name.endsWith('/') ? 0o040755 : 0o100644);
    central.writeUInt32LE((attributes << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    directory.push(central, filename);
    offset += local.length + localFilename.length + compressed.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, central, end]);
}

const zipManifest = () => ({ name: 'theme.json', data: Buffer.from(JSON.stringify(document())), deflate: true });
const zipAsset = { name: assetPath, data: png };

function availableVersions() {
  const initial = normal();
  const value = { ...document(), version: '1.2.4', name: 'Review fixture updated' };
  const updated = zip([{ name: 'theme.json', data: Buffer.from(JSON.stringify(value)) }, zipAsset]);
  const original = input(initial);
  const next: CatalogueTheme = {
    ...input(updated),
    version: value.version,
    name: value.name,
    package: { ...input(updated).package, url: zipUrl.replace('v1.2.3', 'v1.2.4') },
  };
  return { original, next, initial, updated };
}

function catalogueEntries(themes: CatalogueTheme[]) {
  return Response.json({ schema: 'orbis.theme-framework-catalogue.v1', themes });
}

function accountConfig() {
  return { get: () => ({ dataDir: temporaryDirectory }) } as unknown as ConfigurationService;
}

function frameworkRoot(account = 7) {
  return path.join(os.tmpdir(), 'state', 'theme-packs', String(account), '.framework');
}

function configuredThemes() {
  const first = document();
  first.settings = [
    { key: 'enabled', label: 'Use accents', group: 'look', kind: 'boolean', default: true },
    { key: 'spacing', label: 'Extra spacing', group: 'look', kind: 'integer', default: 2, min: 0, max: 10, step: 2 },
    { key: 'tint', label: 'Accent colour', group: 'look', kind: 'colour', default: '#2244aa' },
    { key: 'icon', label: 'Home icon', group: 'look', kind: 'asset', assetKind: 'icon', default: null },
  ];
  first.customisation.sections = [{ id: 'look', label: 'Appearance', settings: first.settings.map(({ key }) => key) }];
  const updated = { ...first, version: '1.2.4', settingsVersion: 2 };
  const originalBytes = archive(manifest(first), member(assetPath, png));
  const updatedBytes = archive(manifest(updated), member(assetPath, png));
  const original = input(originalBytes);
  const next = {
    ...input(updatedBytes),
    version: updated.version,
    package: { ...input(updatedBytes).package, url: packageUrl.replace('v1.2.3', 'v1.2.4') },
  };
  return { original, next, originalBytes, updatedBytes };
}

let temporaryDirectory: string | undefined;

beforeEach(async () => {
  temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-theme-review-test-'));
  vi.stubEnv('TMPDIR', temporaryDirectory);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (temporaryDirectory) {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
    temporaryDirectory = undefined;
  }
});

it('reviews a catalogue archive via the operator controller and cleans its temporary files', async () => {
  expect(validateThemeFrameworkDocument(document())).toMatchObject({ valid: true });
  const before = await files();
  const bytes = normal();
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-theme-test-'));
  try {
    const file = path.join(scratch, 'archive.tar.gz');
    await fs.writeFile(file, bytes);
    await expect(inspectFrameworkArchive(file, input(bytes), AbortSignal.timeout(5_000))).resolves.toEqual(document());
  } finally {
    await fs.rm(scratch, { recursive: true });
  }
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(jsonCatalogue(input(bytes)))
    .mockResolvedValueOnce(Response.redirect(assetUrl, 302))
    .mockResolvedValueOnce(body(bytes));
  vi.stubGlobal('fetch', fetcher);
  const service = new ThemeFrameworkCatalogueService();
  const controller = new ThemeFrameworkCatalogueController(service);
  for (const access of [
    { authMethod: 'cli', user: { operator: true } },
    { authMethod: 'session', user: { operator: false } },
  ]) {
    expect(() => controller.review(access as never, 'review-fixture', '1.2.3')).toThrow('An operator session is required');
  }
  expect(fetcher).not.toHaveBeenCalled();
  const pending = controller.review(operator, 'review-fixture', '1.2.3');
  expect(service.review('review-fixture', '1.2.3')).toBe(pending);
  expect(() => service.review('review-fixture', '2.0.0')).toThrow('already running');
  await expect(pending).resolves.toEqual({ state: 'archive-verified', id: 'review-fixture', version: '1.2.3', assets: 1 });
  expect(await files()).toEqual(before);
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([THEME_CATALOGUE_URL, packageUrl, assetUrl]);
  expect(fetcher.mock.calls[2]?.[1]).toMatchObject({ redirect: 'manual' });
  expect((await service.read()).runtimeAvailable).toBe(true);
});

it('mounts archive review behind an operator session and the same-origin guard', async () => {
  const bytes = normal();
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(jsonCatalogue(input(bytes)))
    .mockResolvedValueOnce(body(bytes));
  vi.stubGlobal('fetch', fetcher);
  const module = await Test.createTestingModule({
    controllers: [ThemeFrameworkCatalogueController],
    providers: [ThemeFrameworkCatalogueService, { provide: LoggerService, useValue: { debug: vi.fn() } }],
  }).compile();
  const app = module.createNestApplication();
  app.setGlobalPrefix('/api');
  app.use((request: Request, _response: ExpressResponse, next: NextFunction) => {
    const actor = request.get('X-Fixture-Actor');
    if (actor) {
      request.user = { operator: actor !== 'member' } as Request['user'];
      request.authMethod = actor === 'cli' ? 'cli' : 'session';
    }
    next();
  });
  await app.init();
  const review = () =>
    supertest(app.getHttpServer()).post('/api/theme-framework/packages/review-fixture/1.2.3/review').set('Host', 'orbis.example.test');
  try {
    await review().expect(401);
    await review().set('X-Fixture-Actor', 'cli').expect(403);
    await review().set('X-Fixture-Actor', 'member').set('Origin', 'http://orbis.example.test').expect(403);
    await review().set('X-Fixture-Actor', 'operator').set('Origin', 'http://other.example.test').expect(403);
    expect(fetcher).not.toHaveBeenCalled();
    await review()
      .set('X-Fixture-Actor', 'operator')
      .set('Origin', 'http://orbis.example.test')
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { state: 'archive-verified', id: 'review-fixture', version: '1.2.3', assets: 1 });
  } finally {
    await app.close();
  }
});

it('reviews ZIP packages with stored and deflated members regardless of manifest order', async () => {
  const before = await files();
  const bytes = zip([{ name: 'assets/', data: Buffer.alloc(0) }, zipAsset, zipManifest()]);
  const theme = input(bytes);
  theme.package.url = zipUrl;
  const fetcher = vi.fn().mockResolvedValueOnce(jsonCatalogue(theme)).mockResolvedValueOnce(body(bytes));
  vi.stubGlobal('fetch', fetcher);
  await expect(new ThemeFrameworkCatalogueService().review(theme.id, theme.version)).resolves.toEqual({
    state: 'archive-verified',
    id: theme.id,
    version: theme.version,
    assets: 1,
  });
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([THEME_CATALOGUE_URL, zipUrl]);
  expect(await files()).toEqual(before);
});

it('rejects ZIPs with undeclared, duplicate, missing, unsupported or damaged members', async () => {
  const before = await files();
  const malformed = [
    zip([zipAsset]),
    zip([zipManifest()]),
    zip([zipManifest(), zipAsset, zipAsset]),
    zip([zipManifest(), zipAsset, zipManifest()]),
    zip([zipManifest(), zipAsset, { name: 'assets/unlisted.png', data: png }]),
    zip([zipManifest(), { ...zipAsset, mode: 0o120777 }]),
    zip([zipManifest(), { ...zipAsset, localName: 'assets/icons/other.png' }]),
    zip([zipManifest(), { ...zipAsset, checksum: 0 }]),
    zip([zipManifest(), { ...zipAsset, data: Buffer.alloc(png.length) }]),
    zip([zipManifest(), { ...zipAsset, data: Buffer.alloc(png.length + 1), deflate: true }]),
    normal(),
  ];
  for (const bytes of malformed) {
    const theme = input(bytes);
    theme.package.url = zipUrl;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonCatalogue(theme)).mockResolvedValueOnce(body(bytes)));
    await expect(new ThemeFrameworkCatalogueService().review(theme.id, theme.version)).rejects.toThrow('could not be verified');
    expect(await files()).toEqual(before);
  }
});

it('rejects unverifiable content and cleans up each failed review', async () => {
  const before = await files();
  const badType = document();
  const asset = badType.assets[0];
  if (!asset || !('width' in asset)) throw new Error('Missing fixture asset');
  asset.width = 2;
  const malformed = [
    archive(manifest(), member(assetPath, png), member(assetPath, png)),
    archive(manifest()),
    archive(member(assetPath, png), manifest()),
    archive(manifest(), member(assetPath, png), member('assets/unlisted.png', png)),
    archive(manifest(), member('assets/other/', undefined, '5'), member(assetPath, png)),
    archive(manifest(), member(assetPath, undefined, '2')),
    archive(manifest({ ...document(), id: 'other-theme' }), member(assetPath, png)),
    archive(manifest(badType), member(assetPath, png)),
    archive(manifest(), member(assetPath, Buffer.alloc(png.length, 135))),
  ];
  for (const bytes of malformed) {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonCatalogue(input(bytes)))
        .mockResolvedValueOnce(body(bytes)),
    );
    await expect(new ThemeFrameworkCatalogueService().review('review-fixture', '1.2.3')).rejects.toThrow('could not be verified');
    expect(await files()).toEqual(before);
  }
});

it.each(['zip', 'ustar'] as const)('rejects a %s PNG whose header and digest pass but whose pixels cannot decode', async (format) => {
  const malformed = png.subarray(0, 33);
  const value = document();
  const asset = value.assets[0];
  if (!asset) throw new Error('Missing fixture asset');
  Object.assign(asset, { bytes: malformed.length, sha256: hash(malformed) });
  const bytes =
    format === 'zip'
      ? zip([
          { name: 'theme.json', data: Buffer.from(JSON.stringify(value)) },
          { name: assetPath, data: malformed },
        ])
      : archive(manifest(value), member(assetPath, malformed));
  const theme = input(bytes);
  if (format === 'zip') theme.package.url = zipUrl;
  const before = await files();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonCatalogue(theme)).mockResolvedValueOnce(body(bytes)));
  await expect(new ThemeFrameworkCatalogueService().review(theme.id, theme.version)).rejects.toThrow('could not be verified');
  expect(await files()).toEqual(before);
});

it('limits archive download to the exact catalogue identity and approved provider', async () => {
  const bytes = normal();
  const theme = input(bytes);
  const before = await files();
  for (const result of [
    Response.redirect('https://other.example/unexpected', 302),
    new Response(new Uint8Array(bytes), { headers: { 'Content-Encoding': 'gzip' } }),
    new Response(new Uint8Array(bytes), { status: 206 }),
    new Response(new Uint8Array(Buffer.alloc(bytes.length))),
    new Response(new Uint8Array(Buffer.concat([bytes, Buffer.alloc(1)]))),
  ]) {
    const fetcher = vi.fn().mockResolvedValueOnce(jsonCatalogue(theme)).mockResolvedValueOnce(result);
    vi.stubGlobal('fetch', fetcher);
    const service = new ThemeFrameworkCatalogueService();
    await expect(service.review('review-fixture', '1.2.4')).rejects.toThrow('not in the current catalogue');
    await expect(service.review('review-fixture', '1.2.3')).rejects.toThrow('could not be verified');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await files()).toEqual(before);
  }
});

it('installs, updates and rolls back actual archives, with versioned same-account reads through the API', async () => {
  const { original, next, initial, updated } = availableVersions();
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(catalogueEntries([original, next]))
    .mockResolvedValueOnce(body(initial))
    .mockResolvedValueOnce(body(updated));
  vi.stubGlobal('fetch', fetcher);
  const module = await Test.createTestingModule({
    controllers: [ThemeFrameworkInstallController],
    providers: [
      ThemeFrameworkInstallService,
      ThemeFrameworkCatalogueService,
      { provide: ConfigurationService, useValue: accountConfig() },
      { provide: LoggerService, useValue: { debug: vi.fn() } },
    ],
  }).compile();
  const app = module.createNestApplication();
  app.setGlobalPrefix('/api');
  app.use((request: Request, _response: ExpressResponse, pass: NextFunction) => {
    const actor = request.get('X-Fixture-Actor');
    if (actor) {
      request.user = { id: actor === 'other-account' ? 8 : 7, operator: actor !== 'member' } as Request['user'];
      request.authMethod = actor === 'cli' ? 'cli' : 'session';
    }
    pass();
  });
  await app.init();
  const client = supertest(app.getHttpServer());
  const root = '/api/theme-framework';
  const installed = `${root}/installed/review-fixture`;
  const pkg = `${root}/packages/review-fixture`;
  const as = (request: ReturnType<typeof client.get>, actor = 'operator') =>
    request.set('X-Fixture-Actor', actor).set('Host', 'orbis.example.test').set('Origin', 'http://orbis.example.test');
  try {
    await client.get(`${root}/installed`).expect(401);
    await as(client.get(`${root}/installed`), 'member').expect(403);
    await as(client.post(`${pkg}/1.2.3/install`), 'cli').expect(403);
    await as(client.post(`${pkg}/1.2.3/install`))
      .set('Origin', 'http://other.example.test')
      .expect(403);
    expect(fetcher).not.toHaveBeenCalled();

    const first = { id: original.id, name: original.name, version: original.version, previousVersion: null };
    await as(client.get(`${root}/installed`)).expect(200, { installed: [], runtimeAvailable: true });
    await as(client.get(`${root}/appearance`)).expect(200, { revision: 0, mode: 'inherit' });
    await as(client.post(`${pkg}/1.2.3/install`)).expect(200, { installed: [first], runtimeAvailable: true });
    await as(client.post(`${pkg}/1.2.3/install`)).expect(200, { installed: [first], runtimeAvailable: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const asset = await as(client.get(`${installed}/1.2.3/assets/sample`))
      .expect('Cache-Control', 'private, no-store')
      .expect('X-Content-Type-Options', 'nosniff')
      .expect('Cross-Origin-Resource-Policy', 'same-origin')
      .expect('Content-Type', 'image/png')
      .expect('ETag', `"${hash(png)}"`)
      .expect(200);
    expect(Buffer.from(asset.body)).toEqual(png);
    await as(client.get(`${installed}/1.2.3/settings`), 'other-account').expect(404);
    const settings = await as(client.get(`${installed}/1.2.3/settings`))
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(settings.body).toMatchObject({ revision: 0, values: [], settingsNeedReview: false });
    await as(client.put(`${installed}/1.2.3/settings`), 'member')
      .send({ expectedRevision: 0, values: [] })
      .expect(403);
    await as(client.put(`${installed}/1.2.3/settings`))
      .set('Origin', 'http://other.example.test')
      .send({ expectedRevision: 0, values: [] })
      .expect(403);
    const saved = await as(client.put(`${installed}/1.2.3/settings`))
      .send({ expectedRevision: 0, values: [] })
      .expect(200);
    expect(saved.body).toMatchObject({ revision: 1, values: [] });
    await as(client.get(`${installed}/1.2.3/assets/sample`), 'other-account').expect(404);
    await expect(new ThemeFrameworkInstallService(accountConfig(), new ThemeFrameworkCatalogueService()).list(7)).resolves.toEqual({
      installed: [first],
      runtimeAvailable: true,
    });
    await as(client.post(`${pkg}/1.2.4/install`)).expect(200, {
      installed: [{ ...first, name: next.name, version: '1.2.4', previousVersion: '1.2.3' }],
      runtimeAvailable: true,
    });
    await as(client.get(`${installed}/1.2.3/assets/sample`)).expect(404);
    await as(client.delete(`${installed}/1.2.3`)).expect(409);
    await as(client.get(`${installed}/1.2.4`))
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    for (let retry = 0; retry < 2; retry++) {
      await as(client.post(`${installed}/1.2.3/rollback`)).expect(200, {
        installed: [{ ...first, previousVersion: '1.2.4' }],
        runtimeAvailable: true,
      });
    }
    await as(client.get(`${installed}/1.2.3/assets/sample`)).expect(200);
    const sibling = path.join(frameworkRoot(), '../legacy-sibling');
    await fs.writeFile(sibling, 'retain');
    await as(client.delete(`${installed}/1.2.3`)).expect(200, { installed: [], runtimeAvailable: true });
    await as(client.delete(`${installed}/1.2.3`)).expect(200, { installed: [], runtimeAvailable: true });
    await as(client.get(`${installed}/1.2.3/assets/sample`)).expect(404);
    await expect(fs.readdir(frameworkRoot())).resolves.toEqual(['registry.json']);
    await expect(fs.readFile(sibling, 'utf8')).resolves.toBe('retain');
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    await app.close();
  }
});

it('cleans a failed partial install and leaves the existing version available', async () => {
  const { original, next, initial } = availableVersions();
  const brokenImage = png.subarray(0, 33);
  const value = { ...document(), version: next.version, name: next.name };
  const firstAsset = value.assets[0];
  if (!firstAsset) throw new Error('Missing fixture asset');
  const missingPixels = 'assets/icons/corrupt.png';
  value.assets.push({ ...firstAsset, id: 'corrupt', path: missingPixels, bytes: brokenImage.length, sha256: hash(brokenImage) });
  const bytes = zip([{ name: 'theme.json', data: Buffer.from(JSON.stringify(value)) }, zipAsset, { name: missingPixels, data: brokenImage }]);
  const broken = { ...next, package: { ...next.package, bytes: bytes.length, sha256: hash(bytes) } };
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(catalogueEntries([original, broken]))
      .mockResolvedValueOnce(body(initial))
      .mockResolvedValueOnce(body(bytes)),
  );
  const service = new ThemeFrameworkInstallService(accountConfig(), new ThemeFrameworkCatalogueService());
  const before = await service.install(7, original.id, original.version);
  const filesBefore = (await fs.readdir(frameworkRoot())).sort();
  await expect(service.install(7, next.id, next.version)).rejects.toThrow('archive could not be verified');
  await expect(service.list(7)).resolves.toEqual(before);
  expect((await fs.readdir(frameworkRoot())).sort()).toEqual(filesBefore);
  await expect(service.asset(7, original.id, original.version, 'sample')).resolves.toMatchObject({ data: png });
});

it('rejects changed retained bytes before serving a payload or rolling back to it', async () => {
  const { original, next, initial, updated } = availableVersions();
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(catalogueEntries([original, next]))
      .mockResolvedValueOnce(body(initial))
      .mockResolvedValueOnce(body(updated)),
  );
  const service = new ThemeFrameworkInstallService(accountConfig(), new ThemeFrameworkCatalogueService());
  await service.install(7, original.id, original.version);
  const oldPayload = (await fs.readdir(frameworkRoot())).find((name) => name.startsWith('payload-'));
  if (!oldPayload) throw new Error('Missing retained fixture');
  const before = await service.install(7, next.id, next.version);
  await fs.writeFile(path.join(frameworkRoot(), oldPayload, 'asset-sample'), Buffer.alloc(png.length));
  await expect(service.rollback(7, original.id, original.version)).rejects.toThrow('storage needs a review');
  await expect(service.list(7)).resolves.toEqual(before);
  const current = (await fs.readdir(frameworkRoot())).find((name) => name.startsWith('payload-') && name !== oldPayload);
  if (!current) throw new Error('Missing updated fixture');
  const target = path.join(frameworkRoot(), current, 'asset-sample');
  await fs.rm(target);
  await fs.symlink(path.join(frameworkRoot(), oldPayload, 'asset-sample'), target);
  await expect(service.asset(7, next.id, next.version, 'sample')).rejects.toThrow('storage needs a review');
});

it('keeps the current package when publication fails and collects the unpublished payload on retry', async () => {
  const { original, next, initial, updated } = availableVersions();
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(catalogueEntries([original, next]))
    .mockResolvedValueOnce(body(initial))
    .mockResolvedValueOnce(body(updated))
    .mockResolvedValueOnce(body(updated));
  vi.stubGlobal('fetch', fetcher);
  const service = new ThemeFrameworkInstallService(accountConfig(), new ThemeFrameworkCatalogueService());
  const before = await service.install(7, original.id, original.version);
  const publish = fs.rename;
  const registryFile = path.join(frameworkRoot(), 'registry.json');
  const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === registryFile) throw Object.assign(new Error('Fixture publication failure'), { code: 'EIO' });
    return publish(from, to);
  });
  try {
    await expect(service.install(7, next.id, next.version)).rejects.toThrow('storage needs a review');
  } finally {
    rename.mockRestore();
  }
  await expect(service.list(7)).resolves.toEqual(before);
  await expect(service.asset(7, next.id, next.version, 'sample')).rejects.toThrow('unavailable');
  const orphan = new Set(await fs.readdir(frameworkRoot()));
  expect(orphan.size).toBe(3);
  await expect(service.install(7, next.id, next.version)).resolves.toMatchObject({
    installed: [{ version: next.version, previousVersion: original.version }],
  });
  const retained = await fs.readdir(frameworkRoot());
  expect(retained).toHaveLength(3);
  expect(retained.filter((name) => orphan.has(name))).toHaveLength(2);
});

it('keeps typed settings by account, theme and settings version through updates, rollback and Default', async () => {
  vi.stubEnv('ORBIS_VERSION', 'v0.9.14');
  const { original, next, originalBytes, updatedBytes } = configuredThemes();
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(catalogueEntries([original, next]))
    .mockResolvedValueOnce(body(originalBytes))
    .mockResolvedValueOnce(body(updatedBytes));
  vi.stubGlobal('fetch', fetcher);
  const service = new ThemeFrameworkInstallService(accountConfig(), new ThemeFrameworkCatalogueService());
  const values = [
    { key: 'enabled', value: false },
    { key: 'spacing', value: 0 },
    { key: 'tint', value: null },
    { key: 'icon', value: 'sample' },
  ];
  await expect(service.readAppearance(7)).resolves.toEqual({ revision: 0, mode: 'inherit' });
  await expect(service.startupAppearance(7)).resolves.toBe('inherit');
  await service.install(7, original.id, original.version);
  await expect(service.saveSettings(7, original.id, original.version, { expectedRevision: 0, values })).resolves.toMatchObject({
    revision: 1,
    values,
  });
  await expect(service.saveSettings(7, original.id, original.version, { expectedRevision: 0, values: [] })).rejects.toThrow('preferences changed');
  await expect(
    service.saveSettings(7, original.id, original.version, { expectedRevision: 1, values: [{ key: 'spacing', value: 3 }] }),
  ).rejects.toThrow('do not belong');
  await expect(service.saveSettings(7, original.id, original.version, { expectedRevision: 1, values: [values[0], values[0]] })).rejects.toThrow(
    'do not belong',
  );
  await expect(service.settings(8, original.id, original.version)).rejects.toThrow('unavailable');
  await expect(
    new ThemeFrameworkInstallService(accountConfig(), new ThemeFrameworkCatalogueService()).settings(7, original.id, original.version),
  ).resolves.toMatchObject({ revision: 1, values });

  await service.install(7, next.id, next.version);
  await expect(service.settings(7, next.id, next.version)).resolves.toMatchObject({ revision: 1, values: [], settingsNeedReview: false });
  await service.saveSettings(7, next.id, next.version, { expectedRevision: 1, values: [{ key: 'spacing', value: 10 }] });
  await service.rollback(7, original.id, original.version);
  await expect(service.settings(7, original.id, original.version)).resolves.toMatchObject({ revision: 2, values });
  await expect(
    service.selectAppearance(7, { expectedRevision: 2, selection: { kind: 'framework', theme: { id: original.id, version: original.version } } }),
  ).resolves.toMatchObject({ revision: 3, mode: 'framework', values });
  await expect(service.startupAppearance(7)).resolves.toBe('framework');
  await expect(service.selectAppearance(7, { expectedRevision: 3, selection: { kind: 'default' } })).resolves.toEqual({
    revision: 4,
    mode: 'default',
  });
  await expect(service.settings(7, original.id, original.version)).resolves.toMatchObject({ revision: 4, values });
  await service.rollback(7, next.id, next.version);
  await expect(service.settings(7, next.id, next.version)).resolves.toMatchObject({ values: [{ key: 'spacing', value: 10 }] });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('uses Default when a retained selection requires another release and clears the selection on removal', async () => {
  vi.stubEnv('ORBIS_VERSION', 'v0.9.14');
  const { original, originalBytes } = configuredThemes();
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(catalogueEntries([original]))
      .mockResolvedValueOnce(body(originalBytes)),
  );
  const service = new ThemeFrameworkInstallService(accountConfig(), new ThemeFrameworkCatalogueService());
  await service.install(7, original.id, original.version);
  const file = path.join(frameworkRoot(), 'registry.json');
  const registry: Record<string, unknown> = JSON.parse(await fs.readFile(file, 'utf8'));
  registry.appearance = {
    revision: 2,
    selection: { kind: 'framework', theme: { id: original.id, version: original.version } },
    namespaces: [{ id: original.id, settingsVersion: 1, values: [{ key: 'spacing', value: 0 }] }],
  };
  await fs.writeFile(file, JSON.stringify(registry));
  await expect(service.startupAppearance(7)).resolves.toBe('framework');
  await expect(service.startupAppearance(8)).resolves.toBe('inherit');
  await expect(service.readAppearance(7)).resolves.toMatchObject({ revision: 2, mode: 'framework', values: [{ key: 'spacing', value: 0 }] });
  vi.stubEnv('ORBIS_VERSION', 'v0.9.16');
  await expect(service.readAppearance(7)).resolves.toEqual({ revision: 2, mode: 'default', reason: 'compatibility' });
  await service.remove(7, original.id, original.version);
  await expect(service.startupAppearance(7)).resolves.toBe('default');
  await expect(service.readAppearance(7)).resolves.toEqual({ revision: 3, mode: 'default' });
  expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({
    appearance: { namespaces: [{ id: original.id, settingsVersion: 1, values: [{ key: 'spacing', value: 0 }] }] },
  });
});
