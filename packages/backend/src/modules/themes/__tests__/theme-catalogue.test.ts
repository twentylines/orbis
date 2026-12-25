import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addVersion, publicKeyText, sealCatalogue } from '../theme-catalogue-writer';
import { type Catalogue, ThemeCatalogueService } from '../theme-catalogue.service';
import { ThemeStoreService } from '../theme-store.service';
import { folder } from './theme-package.fixture';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

let root: string;
let shop: string;
let key: KeyObject;
let catalogue: Catalogue;
const logger = { error: vi.fn(), warn: vi.fn() } as unknown as LoggerService;

const start = (address = pathToFileURL(path.join(shop, 'catalogue.json')).href) => {
  vi.stubEnv('ORBIS_THEME_CATALOGUE', address);
  vi.stubEnv('ORBIS_THEME_CATALOGUE_KEY', publicKeyText(key));
  const store = new ThemeStoreService({ get: () => ({ dataDir: root }) } as unknown as ConfigurationService, logger);
  return { store, service: new ThemeCatalogueService(store, logger) };
};
const publish = async (change: (value: Catalogue) => void = () => undefined, signer = key) => {
  catalogue.issue++;
  change(catalogue);
  await fs.writeFile(path.join(shop, 'catalogue.json'), sealCatalogue(catalogue, signer));
};
const add = (id: string, version: string, orbis = '0.9.15') =>
  addVersion(catalogue, shop, folder(id, version), { orbis, date: '2026-12-25', notes: `About ${version}` });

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

it('is not there unless one is configured', async () => {
  vi.stubEnv('ORBIS_THEME_CATALOGUE', '');
  const { store } = start('');
  const service = new ThemeCatalogueService(store, logger);
  expect(await service.list()).toEqual({ available: false, problem: null, themes: [] });
  await expect(service.install('hills')).rejects.toThrow('There is no theme store.');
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
  await first.service.install('hills');
  await first.store.choose(7, { theme: 'hills' });
  expect(first.service.updateFor('hills', '1.10.0')).toBeNull();

  vi.stubEnv('ORBIS_VERSION', '0.9.16');
  const next = start();
  await next.service.list();
  expect(next.service.updateFor('hills', '1.10.0')).toEqual({ version: '2.0.0', notes: 'About 2.0.0' });
  await next.service.install('hills');
  expect((await next.store.current(7)).look?.version).toBe('2.0.0');
});

it('says that a theme needs a newer Orbis', async () => {
  await add('lake', '1.0.0', '1.0.0');
  await publish();
  const { service } = start();
  expect((await service.list()).themes.find(({ id }) => id === 'lake')).toMatchObject({
    newest: null,
    problem: 'It needs a newer Orbis. Update Orbis first.',
  });
  await expect(service.install('lake')).rejects.toThrow('Theme lake cannot be installed. It needs a newer Orbis. Update Orbis first.');
});

it('switches off what the store withdraws, only for themes that came from it, and back on', async () => {
  const first = start();
  await first.service.install('hills');
  await first.store.choose(7, { theme: 'hills' });
  await first.store.install(folder('lake'), 'file');
  await publish((value) => {
    value.withdrawn = [
      { id: 'hills', versions: ['1.0.0'], reason: 'It is broken on phones.' },
      { id: 'lake', reason: 'Copied.' },
    ];
  });
  const second = start();
  await expect(second.service.install('hills')).rejects.toThrow('It was withdrawn: It is broken on phones.');
  expect(await second.store.current(7)).toMatchObject({ look: null, problem: { reason: 'It was withdrawn: It is broken on phones.' } });
  expect((await second.store.installed()).themes.find(({ id }) => id === 'lake')?.withdrawn).toBeUndefined();

  await add('hills', '1.0.1');
  await publish();
  const third = start();
  await third.service.install('hills');
  expect((await third.store.current(7)).look?.version).toBe('1.0.1');
});

it('uses nothing of a store that is forged, older than before or damaged', async () => {
  const old = await fs.readFile(path.join(shop, 'catalogue.json'));
  await publish((value) => {
    value.withdrawn = [{ id: 'hills', reason: 'Harmful.' }];
  });
  await start().service.list();
  await fs.writeFile(path.join(shop, 'catalogue.json'), old);
  expect(await start().service.list()).toMatchObject({ problem: expect.stringContaining('older list'), themes: [] });

  await publish(undefined, generateKeyPairSync('ed25519').privateKey);
  const forged = start();
  expect(await forged.service.list()).toMatchObject({ problem: expect.stringContaining('could not prove'), themes: [] });
  await expect(forged.service.install('hills')).rejects.toThrow('could not prove');

  await fs.writeFile(path.join(shop, 'catalogue.json'), '<html>');
  expect(await start().service.list()).toMatchObject({ problem: 'The theme store cannot be reached. Try again later.' });
});

it('installs nothing when the package is not the announced one', async () => {
  const { service, store } = start();
  await service.list();
  const [entry] = catalogue.themes;
  const file = path.join(shop, entry?.versions[0]?.package.url ?? '');
  const bytes = await fs.readFile(file);
  bytes.writeUInt8(1, 60);
  await fs.writeFile(file, bytes);
  await expect(service.install('hills')).rejects.toThrow('is not what the store announced');
  await fs.appendFile(file, 'more');
  await expect(service.install('hills')).rejects.toThrow('could not be downloaded');
  await fs.rm(file);
  await expect(service.install('hills')).rejects.toThrow('could not be downloaded');

  for (const url of ['../../etc/passwd', 'file:///etc/passwd', 'https://example.com/a.orbis']) {
    await publish((value) => {
      const version = value.themes[0]?.versions[0];
      if (version) version.package.url = url;
    });
    await expect(start().service.install('hills')).rejects.toThrow('could not be downloaded');
  }
  expect((await store.installed()).themes).toEqual([]);
});

it('works the same over the network, and never leads from there to the disk', async () => {
  const server = http.createServer((request, response) => {
    void fs.readFile(path.join(shop, path.basename(request.url ?? ''))).then(
      (bytes) => response.end(bytes),
      () => response.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/catalogue.json`;
    const { service, store } = start(address);
    await service.install('hills');
    expect((await store.installed()).themes).toMatchObject([{ id: 'hills', source: 'catalogue' }]);
    await publish((value) => {
      const version = value.themes[0]?.versions[0];
      if (version) version.package.url = pathToFileURL(path.join(shop, 'catalogue.json')).href;
    });
    await expect(start(address).service.install('hills')).rejects.toThrow('could not be downloaded');
  } finally {
    server.close();
  }
  expect(() => start('http://example.com/catalogue.json')).toThrow('https://');
});
