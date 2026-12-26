import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HostUpdatesService, HostUpdateStatus } from '../../host-updates/host-updates.service';
import type { Catalogue } from '../theme-catalogue-schema';
import { ThemeCatalogueService } from '../theme-catalogue.service';
import { addVersion, sealCatalogue } from '../theme-catalogue-writer';
import { publicKeyText } from '../theme-publication';
import { ThemeStoreService } from '../theme-store.service';
import { ThemesWithOrbisService } from '../themes-with-orbis.service';
import { folder } from './theme-package.fixture';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

let root: string;
let shop: string;
let key: KeyObject;
let catalogue: Catalogue;
let status: HostUpdateStatus;
let store: ThemeStoreService;
const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as LoggerService;
const config = { get: () => ({ dataDir: root }) } as unknown as ConfigurationService;
const host = { status: async () => status } as HostUpdatesService;

const settled = (tag: string): HostUpdateStatus => ({
  available: true,
  enrolled: true,
  imageMatches: true,
  coreState: 'running',
  coreHealth: 'healthy',
  currentTag: tag,
  job: { id: 'a', state: 'complete', targetTag: tag, startedAt: 1 },
});
const publish = async () => {
  catalogue.issue++;
  await fs.writeFile(path.join(shop, 'catalogue.json'), sealCatalogue(catalogue, key));
};
const add = (id: string, version: string, orbis = '0.9.15') =>
  addVersion(catalogue, shop, folder(id, version), { orbis, date: '2026-12-26', notes: '' });
const start = () => {
  store = new ThemeStoreService(config, logger);
  const themes = new ThemeCatalogueService(config, store, logger);
  return { themes, service: new ThemesWithOrbisService(config, host, themes, store, logger) };
};
const versions = async () => Object.fromEntries((await store.installed()).themes.map(({ id, version }) => [id, version]));

/** Both themes are installed, and newer versions wait that need the next Orbis. */
const beforeUpdate = async () => {
  const { themes, service } = start();
  for (const id of ['hills', 'lakes']) {
    const newest = (await themes.details(id)).newest;
    if (!newest) throw new Error('no offer');
    await themes.install(id, newest);
  }
  expect(await service.follow()).toBe(true);
  await add('hills', '2.0.0', '0.9.16');
  await add('lakes', '2.0.0', '0.9.16');
  await publish();
};

beforeEach(async () => {
  vi.stubEnv('ORBIS_VERSION', '0.9.15');
  status = settled('0.9.15');
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-themes-'));
  shop = path.join(root, 'shop');
  await fs.mkdir(shop);
  await fs.mkdir(path.join(root, 'state'));
  key = generateKeyPairSync('ed25519').privateKey;
  vi.stubEnv('ORBIS_THEME_CATALOGUE', pathToFileURL(path.join(shop, 'catalogue.json')).href);
  vi.stubEnv('ORBIS_THEME_CATALOGUE_KEY', publicKeyText(key));
  catalogue = { version: 1, issue: 0, themes: [], withdrawn: [] };
  await add('hills', '1.0.0');
  await add('lakes', '1.0.0');
  await publish();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it('updates themes from the store once after an Orbis update, and not again for the same version', async () => {
  await beforeUpdate();
  vi.stubEnv('ORBIS_VERSION', '0.9.16');
  status = settled('0.9.16');
  expect(await start().service.follow()).toBe(true);
  expect(await versions()).toEqual({ hills: '2.0.0', lakes: '2.0.0' });

  await add('hills', '3.0.0', '0.9.16');
  await publish();
  expect(await start().service.follow()).toBe(true);
  expect(await versions()).toEqual({ hills: '2.0.0', lakes: '2.0.0' });
});

it.each<[string, Partial<HostUpdateStatus>]>([
  ['the update still runs', { job: { id: 'a', state: 'running', targetTag: '0.9.16', startedAt: 1 } }],
  ['the update is being taken back', { job: { id: 'a', state: 'recovering', targetTag: '0.9.16', startedAt: 1 } }],
  ['Orbis is not healthy', { coreHealth: 'starting' }],
  ['the host names another version', { currentTag: '0.9.15' }],
  ['the host does not answer', { available: false }],
])('changes nothing while %s', async (_, change) => {
  await beforeUpdate();
  vi.stubEnv('ORBIS_VERSION', '0.9.16');
  status = { ...settled('0.9.16'), ...change };
  const { service } = start();
  expect(await service.follow()).toBe(false);
  expect(await versions()).toEqual({ hills: '1.0.0', lakes: '1.0.0' });
  status = settled('0.9.16');
  expect(await service.follow()).toBe(true);
  expect(await versions()).toEqual({ hills: '2.0.0', lakes: '2.0.0' });
});

it('waits for the store when it cannot be reached', async () => {
  await beforeUpdate();
  vi.stubEnv('ORBIS_VERSION', '0.9.16');
  status = settled('0.9.16');
  await fs.rename(shop, `${shop}-away`);
  const { service } = start();
  expect(await service.follow()).toBe(false);
  await fs.rename(`${shop}-away`, shop);
  expect(await service.follow()).toBe(true);
  expect(await versions()).toEqual({ hills: '2.0.0', lakes: '2.0.0' });
});

it('updates the others when one theme fails, and gives up on it after a few tries', async () => {
  await beforeUpdate();
  vi.stubEnv('ORBIS_VERSION', '0.9.16');
  status = settled('0.9.16');
  const broken = catalogue.themes.find(({ id }) => id === 'hills')?.versions.find(({ version }) => version === '2.0.0');
  if (!broken) throw new Error('no release');
  await fs.writeFile(path.join(shop, broken.package.url), 'broken');
  const { service } = start();
  const answers = [];
  for (let tries = 0; tries < 5; tries++) answers.push(await service.follow());
  expect(answers).toEqual([false, false, false, false, true]);
  expect(await versions()).toEqual({ hills: '1.0.0', lakes: '2.0.0' });
});

it('changes nothing when another update begins during the download', async () => {
  await beforeUpdate();
  vi.stubEnv('ORBIS_VERSION', '0.9.16');
  const answers = [settled('0.9.16')];
  const { themes } = start();
  const service = new ThemesWithOrbisService(
    config,
    {
      status: async () => answers.shift() ?? { ...settled('0.9.16'), job: { id: 'b', state: 'queued', targetTag: '0.9.17', startedAt: 2 } },
    } as HostUpdatesService,
    themes,
    store,
    logger,
  );
  expect(await service.follow()).toBe(false);
  expect(await versions()).toEqual({ hills: '1.0.0', lakes: '1.0.0' });
});
