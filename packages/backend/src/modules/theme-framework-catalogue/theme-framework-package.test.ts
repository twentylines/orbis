import { LoggerService } from '@/core/logger/logger.service';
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
  expect((await service.read()).runtimeAvailable).toBe(false);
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
