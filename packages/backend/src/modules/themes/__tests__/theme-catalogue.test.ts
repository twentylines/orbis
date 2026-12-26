import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Request, Response } from 'express';
import { ThemeList } from '../theme-list';
import { acquireBackupMaintenance, backupMaintenanceMiddleware } from '@/common/backup-maintenance';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { exportThemes, importThemes, isThemesState } from '../theme-export';
import type { Catalogue } from '../theme-catalogue-schema';
import { addVersion, sealCatalogue } from '../theme-catalogue-writer';
import { ThemeCatalogueService } from '../theme-catalogue.service';
import { publicKeyText } from '../theme-publication';
import { ThemeStoreService } from '../theme-store.service';
import { folder } from './theme-package.fixture';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

let root: string;
let shop: string;
let key: KeyObject;
let catalogue: Catalogue;
const logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as LoggerService;
const config = { get: () => ({ dataDir: root }) } as unknown as ConfigurationService;

const start = (address = pathToFileURL(path.join(shop, 'catalogue.json')).href) => {
  vi.stubEnv('ORBIS_THEME_CATALOGUE', address);
  vi.stubEnv('ORBIS_THEME_CATALOGUE_KEY', publicKeyText(key));
  const store = new ThemeStoreService(config, logger);
  return { store, service: new ThemeCatalogueService(config, store, logger) };
};
const publish = async (change: (value: Catalogue) => void = () => undefined, signer = key) => {
  catalogue.issue++;
  change(catalogue);
  await fs.writeFile(path.join(shop, 'catalogue.json'), sealCatalogue(catalogue, signer));
};
const add = (id: string, version: string, orbis = '0.9.15') =>
  addVersion(catalogue, shop, folder(id, version), { orbis, date: '2026-12-25', notes: `About ${version}` });

function wanted(version = '1.0.0') {
  const release = catalogue.themes.find(({ id }) => id === 'hills')?.versions.find((entry) => entry.version === version);
  if (!release) throw new Error('no release');
  return { version, sha256: release.package.sha256 };
}

it('rejects an offer after its version or package changes, including during a download', async () => {
  const { service, store } = start();
  const original = (await service.details('hills')).newest;
  if (!original) throw new Error('no offer');
  await expect(service.install('hills', { ...original, sha256: 'a'.repeat(64) })).rejects.toThrow('offer changed');
  await expect(
    service.install('hills', original, async () => {
      await add('hills', '2.0.0');
      await publish();
      await service.latest({ afresh: true });
    }),
  ).rejects.toThrow('offer changed');
  await expect(service.install('hills', original)).rejects.toThrow('offer changed');
  expect((await service.details('hills')).newest).toMatchObject(wanted('2.0.0'));
  expect((await store.installed()).themes).toEqual([]);
});

beforeEach(async () => {
  vi.stubEnv('ORBIS_VERSION', '0.9.15');
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-themes-'));
  shop = path.join(root, 'shop');
  await fs.mkdir(shop);
  await fs.mkdir(path.join(root, 'state'));
  key = generateKeyPairSync('ed25519').privateKey;
  catalogue = { version: 1, issue: 0, themes: [], withdrawn: [] };
  await add('hills', '1.0.0');
  await publish();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it.each([404, 200])('waits for the first visit and treats an unpublished default list as empty (%i)', async (status) => {
  const { store } = start();
  vi.stubEnv('ORBIS_THEME_CATALOGUE', undefined);
  vi.stubEnv('ORBIS_THEME_CATALOGUE_KEY', undefined);
  const fetch = vi.fn(async () => Response.json({ themes: [] }, { status }));
  vi.stubGlobal('fetch', fetch);
  const service = new ThemeCatalogueService(config, store, logger);
  try {
    service.onApplicationBootstrap();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetch).not.toHaveBeenCalled();
    expect(service.source?.keyText).toBe('GVFUg6wShycTDKSML583/oSGNEqhEqgGAgikVFS63S4=');
    expect(await service.list()).toMatchObject({ available: true, problem: null, themes: [] });
    expect(fetch).toHaveBeenCalledWith(new URL('https://raw.githubusercontent.com/twentylines/orbis-themes/main/catalogue.json'), expect.anything());
  } finally {
    service.onModuleDestroy();
    vi.unstubAllGlobals();
  }
});

it('points to Memory Lane while a settings restore is waiting for rollback', async () => {
  const list = new ThemeList(vi.fn(), vi.fn(), async () => true, {} as never);
  expect(await list.settleForChange()).toMatchObject({ state: 'unknown', reason: expect.stringContaining('Settings > Memory Lane') });
});

it('can be switched off with empty settings', async () => {
  const { store } = start('');
  vi.stubEnv('ORBIS_THEME_CATALOGUE_KEY', '');
  const service = new ThemeCatalogueService(config, store, logger);
  expect(await service.list()).toEqual({ available: false, problem: null, categories: [], themes: [] });
  await expect(service.install('hills', wanted())).rejects.toThrow('There is no theme store.');
});

it('installs the newest version that fits, and offers and installs updates', async () => {
  await add('hills', '1.10.0');
  await add('hills', '1.9.0');
  await add('hills', '2.0.0', '0.9.16');
  await publish();
  const first = start();
  const [offered] = (await first.service.list()).themes;
  expect(offered).toMatchObject({
    id: 'hills',
    name: 'Theme hills',
    installed: null,
    newest: { version: '1.10.0', notes: 'About 1.10.0' },
    problem: null,
  });
  await first.service.install('hills', wanted('1.10.0'));
  await first.store.choose(7, { theme: 'hills' });
  expect(first.service.updateFor((await first.store.installed()).themes[0])).toBeNull();

  vi.stubEnv('ORBIS_VERSION', '0.9.16');
  const next = start();
  await next.service.list();
  expect(next.service.updateFor((await next.store.installed()).themes[0])).toEqual({ ...wanted('2.0.0'), notes: 'About 2.0.0' });
  await next.service.install('hills', wanted('2.0.0'));
  expect((await next.store.current(7)).look?.version).toBe('2.0.0');
});

it.each(['store', 'publisher'])('keeps the original %s on disk, in backups and through repairs', async (change) => {
  const publisher = publicKeyText(generateKeyPairSync('ed25519').privateKey);
  const setPublisher = (value: Catalogue) => {
    const entry = value.themes[0];
    if (entry) entry.publisher = { name: 'Maker', key: publisher };
  };
  await publish(setPublisher);
  const first = start();
  await first.service.install('hills', wanted());
  await first.store.choose(7, { theme: 'hills' });
  const origin = { store: publicKeyText(key), publisher };
  const { saved } = await exportThemes(first.store, 7);
  if (!saved || !isThemesState(saved.state)) throw new Error('no backup');
  expect(saved.state.themes[0]?.origin).toEqual(origin);
  await first.store.remove('hills');
  const { files } = await importThemes(first.store, 7, saved);
  for (const { relative, data } of files) await fs.writeFile(path.join(root, 'state', relative), data, { mode: 0o600 });
  await fs.rm(path.join(root, 'state/themes/installed.json'));
  expect((await first.store.installed()).themes[0]?.origin).toEqual(origin);
  if (change === 'store') key = generateKeyPairSync('ed25519').privateKey;
  await add('hills', '2.0.0');
  await publish((value) => {
    setPublisher(value);
    const entry = value.themes[0];
    if (change === 'publisher' && entry?.publisher) entry.publisher.key = publicKeyText(generateKeyPairSync('ed25519').privateKey);
    if (change === 'store') value.withdrawn = [{ id: 'hills', versions: ['1.0.0'], reason: 'Different store' }];
  });
  const second = start();
  expect((await second.service.list()).themes[0]).toMatchObject({ newest: null, problem: expect.stringContaining('publisher') });
  expect(second.service.updateFor((await second.store.installed()).themes[0])).toBeNull();
  await expect(second.service.install('hills', wanted('2.0.0'))).rejects.toThrow('store or publisher differs');
  expect((await second.store.current(7)).look?.version).toBe('1.0.0');
});

it('says that a theme needs a newer Orbis', async () => {
  await add('lake', '1.0.0', '1.0.0');
  await publish();
  const { service } = start();
  expect((await service.list()).themes.find(({ id }) => id === 'lake')).toMatchObject({
    newest: null,
    problem: 'It needs a newer Orbis. Update Orbis first.',
  });
  await expect(service.install('lake', wanted())).rejects.toThrow('Theme lake cannot be installed. It needs a newer Orbis. Update Orbis first.');
});

it('offers a theme with names of a newer engine only to an Orbis that can leave them out', async () => {
  const json = { api: '1.2', id: 'hills', name: 'Hills', version: '1.1.0', uses: { '1.99': ['lane.map'] } };
  const css = '[part="lane.map"] { color: red } [part="card"] { color: red }';
  const files = folder('hills', '1.1.0', { 'theme.json': JSON.stringify(json), 'theme.css': css });
  await addVersion(catalogue, shop, files, { date: '2026-12-25' });
  await publish();
  expect(catalogue.themes[0]?.versions.map(({ version, engine }) => [version, engine])).toEqual([
    ['1.0.0', '1.0'],
    ['1.1.0', '1.3'],
  ]);
  const { store, service } = start();
  expect((await service.details('hills')).newest).toMatchObject({ version: '1.1.0', engine: '1.3', state: 'works' });
  await service.install('hills', wanted('1.1.0'));
  await store.choose(7, { theme: 'hills' });
  const [theme] = (await store.installed()).themes;
  const loaded = theme && (await store.load(theme));
  if (!loaded || 'reason' in loaded) throw new Error('not loaded');
  expect(loaded.css).toContain('card');
  expect(loaded.css).not.toContain('lane');
});

it('switches off what the store withdraws, only for themes that came from it, and back on', async () => {
  const first = start();
  await first.service.install('hills', wanted());
  await first.store.choose(7, { theme: 'hills' });
  await first.store.install(folder('lake'), 'file');
  await publish((value) => {
    value.withdrawn = [
      { id: 'hills', versions: ['1.0.0'], reason: 'It is broken on phones.' },
      { id: 'lake', reason: 'Copied.' },
    ];
  });
  const second = start();
  await expect(second.service.install('hills', wanted())).rejects.toThrow('It was withdrawn: It is broken on phones.');
  expect(await second.store.current(7)).toMatchObject({ look: null, problem: { reason: 'It was withdrawn: It is broken on phones.' } });
  expect((await second.store.installed()).themes.find(({ id }) => id === 'lake')?.withdrawn).toBeUndefined();

  await add('hills', '1.0.1');
  await publish();
  const third = start();
  await third.service.install('hills', wanted('1.0.1'));
  expect((await third.store.current(7)).look?.version).toBe('1.0.1');
});

it('uses nothing of a store that is forged, older than before or damaged', async () => {
  const old = await fs.readFile(path.join(shop, 'catalogue.json'));
  await publish((value) => {
    value.withdrawn = [{ id: 'hills', reason: 'Harmful.' }];
  });
  await start().service.list();
  await fs.writeFile(path.join(shop, 'catalogue.json'), old);
  const stopped = [{ id: 'hills', newest: null, problem: 'It was withdrawn: Harmful.' }];
  expect(await start().service.list()).toMatchObject({ problem: expect.stringContaining('older list'), themes: stopped });

  await publish(undefined, generateKeyPairSync('ed25519').privateKey);
  const forged = start();
  expect(await forged.service.list()).toMatchObject({ problem: expect.stringContaining('could not prove'), themes: stopped });
  await fs.rm(path.join(root, 'state/themes/store'), { recursive: true });
  await expect(start().service.install('hills', wanted())).rejects.toThrow('could not prove');

  await fs.writeFile(path.join(shop, 'catalogue.json'), '<html>');
  expect(await start().service.list()).toMatchObject({ problem: 'Orbis cannot read this theme list.' });
});

it('asks again right away after a store could not be reached', async () => {
  await fs.rename(shop, `${shop}-away`);
  const { service } = start();
  await expect(service.install('hills', wanted())).rejects.toThrow('The theme store cannot be reached.');
  await fs.rename(`${shop}-away`, shop);
  expect(await service.list()).toMatchObject({ problem: null, themes: [{ id: 'hills' }] });
  await service.install('hills', wanted());
});

it('installs nothing when the package is not the announced one', async () => {
  const { service, store } = start();
  await service.list();
  const [entry] = catalogue.themes;
  const file = path.join(shop, entry?.versions[0]?.package.url ?? '');
  const bytes = await fs.readFile(file);
  bytes.writeUInt8(1, 60);
  await fs.writeFile(file, bytes);
  await expect(service.install('hills', wanted())).rejects.toThrow('is not what the store announced');
  await fs.appendFile(file, 'more');
  await expect(service.install('hills', wanted())).rejects.toThrow('could not be downloaded');
  await fs.rm(file);
  await expect(service.install('hills', wanted())).rejects.toThrow('could not be downloaded');

  for (const url of ['../../etc/passwd', 'file:///etc/passwd', 'https://example.com/a.orbis']) {
    await publish((value) => {
      const version = value.themes[0]?.versions[0];
      if (version) version.package.url = url;
    });
    await expect(start().service.install('hills', wanted())).rejects.toThrow('could not be downloaded');
  }
  expect((await store.installed()).themes).toEqual([]);
});

it('works the same over the network, and never leads from there to the disk', async () => {
  const server = http.createServer((request, response) => {
    void fs.readFile(path.join(shop, request.url ?? '')).then(
      (bytes) => response.end(bytes),
      () => response.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/catalogue.json`;
    const { service, store } = start(address);
    await service.install('hills', wanted());
    expect((await store.installed()).themes).toMatchObject([{ id: 'hills', source: 'catalogue' }]);
    await publish((value) => {
      const version = value.themes[0]?.versions[0];
      if (version) version.package.url = pathToFileURL(path.join(shop, 'catalogue.json')).href;
    });
    await expect(start(address).service.install('hills', wanted())).rejects.toThrow('could not be downloaded');
  } finally {
    server.close();
  }
});

it.each([
  ['not an address', undefined, 'https:// or file://'],
  ['http://example.com/catalogue.json', undefined, 'https:// or file://'],
  [undefined, 'bm90IGEga2V5', 'ORBIS_THEME_CATALOGUE_KEY is not a public key.'],
  [undefined, '', 'only used together'],
])('stays off and says why when its settings are wrong: %s %s', async (address, publicKey, reason) => {
  const { store } = start(address);
  if (publicKey !== undefined) vi.stubEnv('ORBIS_THEME_CATALOGUE_KEY', publicKey);
  const service = new ThemeCatalogueService(config, store, logger);
  service.onApplicationBootstrap();
  expect(await service.list()).toEqual({ available: false, problem: expect.stringContaining(reason), categories: [], themes: [] });
  await expect(service.install('hills', wanted())).rejects.toThrow('The theme store is off.');
});

it.each(['catalogue.json', '.orbis'])('never keeps a reset waiting for a slow download of %s, and stores nothing meanwhile', async (slow) => {
  let answer: () => void = () => undefined;
  let asked: () => void = () => undefined;
  const stalled = new Promise<void>((resolve) => {
    asked = resolve;
  });
  const server = http.createServer((request, response) => {
    void fs.readFile(path.join(shop, request.url ?? '')).then((bytes) => {
      if (!request.url?.endsWith(slow)) return void response.end(bytes);
      answer = () => void response.end(bytes);
      asked();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { service, store } = start(`http://127.0.0.1:${(server.address() as AddressInfo).port}/catalogue.json`);
  try {
    const installing = service.install('hills', wanted()).then(
      () => 'installed',
      (error: Error) => error.message,
    );
    await stalled;
    const release = await acquireBackupMaintenance(AbortSignal.timeout(1000));
    try {
      answer();
      expect(await installing).toBe('Orbis is finishing something. Nothing was changed. Try again shortly.');
      expect((await store.installed()).themes).toEqual([]);
    } finally {
      release();
    }
    const again = service.install('hills', wanted());
    await vi.waitFor(
      async () => {
        answer();
        expect((await store.installed()).themes).toHaveLength(1);
      },
      { timeout: 20_000 },
    );
    await again;
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it('passes the maintenance gate only on the addresses that ask the store', async () => {
  const held: string[] = [];
  for (const [method, address] of [
    ['GET', 'catalogue'],
    ['POST', 'catalogue/hills'],
    ['DELETE', 'catalogue'],
    ['PUT', 'catalogue/withdrawn'],
    ['POST', 'catalogue'],
    ['GET', 'catalogue/hills'],
    ['GET', `catalogue/hills/pictures/${'a'.repeat(64)}`],
    ['GET', 'mine'],
  ] as const) {
    let finish = () => undefined as unknown;
    const response = {
      setHeader: vi.fn(),
      once: (event: string, run: () => unknown) => {
        if (event === 'finish') finish = run;
      },
    } as unknown as Response;
    backupMaintenanceMiddleware({ method, originalUrl: `/api/themes/${address}` } as Request, response, vi.fn());
    const waiting = new AbortController();
    const lease = acquireBackupMaintenance(waiting.signal);
    waiting.abort();
    await lease.then(
      (release) => release(),
      () => held.push(`${method} ${address}`),
    );
    finish();
  }
  expect(held).toEqual(['DELETE catalogue', 'PUT catalogue/withdrawn', 'POST catalogue', 'GET mine']);
});

it('installs nothing after a reset or with another sign-in than the download began with', async () => {
  const { service, store } = start();
  await service.list();
  const readFile = fs.readFile;
  const spy = vi.spyOn(fs, 'readFile').mockImplementation((async (...values: Parameters<typeof fs.readFile>) => {
    if (String(values[0]).endsWith('.orbis')) (await acquireBackupMaintenance())();
    return readFile(...values);
  }) as never);
  await expect(service.install('hills', wanted())).rejects.toThrow('Orbis was reset or restored meanwhile, so Theme hills was not installed.');
  spy.mockRestore();
  await expect(service.install('hills', wanted(), () => Promise.reject(new Error('Your sign-in changed.')))).rejects.toThrow('Your sign-in changed.');
  expect((await store.installed()).themes).toEqual([]);
});

it('knows what the store withdrew for themes that arrive later', async () => {
  await publish((value) => {
    value.withdrawn = [{ id: 'hills', versions: ['1.0.0'], reason: 'Harmful.' }];
  });
  const { service, store } = start();
  await service.list();
  await expect(store.install(folder('hills'), 'catalogue')).rejects.toThrow('It was withdrawn: Harmful.');
  await store.install(folder('hills', '1.0.1'), 'catalogue');
  expect((await store.installed()).themes[0]?.withdrawn).toBeUndefined();
  await publish((value) => {
    value.withdrawn = [{ id: 'hills', reason: 'Harmful.' }];
  });
  await start().service.list();
  await expect(store.withdraw('hills', null)).rejects.toThrow('only the store can allow it again');
});
