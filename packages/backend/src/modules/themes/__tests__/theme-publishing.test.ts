import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { sha256Hex } from '@/common/values';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportThemes, importThemes } from '../theme-export';
import { sealCatalogue } from '../theme-catalogue-writer';
import { ThemeCatalogueService } from '../theme-catalogue.service';
import { KEY, readCatalogueFile, ThemeDesk } from '../theme-desk';
import { ThemeDraftsService } from '../theme-drafts.service';
import { readPackage, writePackage } from '../theme-files';
import { publicKeyText, writeLetter } from '../theme-publication';
import { ThemePublishingService } from '../theme-publishing.service';
import { ThemeStoreService } from '../theme-store.service';
import { folder, png } from './theme-package.fixture';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

let root: string;
let shop: string;
const storeKey = generateKeyPairSync('ed25519').privateKey;
const logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as LoggerService;
const list = () => path.join(shop, 'catalogue.json');

const server = (name: string) => {
  const directories = { dataDir: path.join(root, name) };
  const get = (key: string) => (key === 'directories' ? directories : { domain: 'olivia.example.org', localDomain: 'tipi.local' });
  const config = { get } as unknown as ConfigurationService;
  const store = new ThemeStoreService(config, logger);
  const drafts = new ThemeDraftsService(config, store, logger);
  const catalogue = new ThemeCatalogueService(config, store, logger);
  return { store, drafts, catalogue, publishing: new ThemePublishingService(config, drafts, catalogue, logger), dataDir: directories.dataDir };
};
/** A picture as a camera writes it, with a note about where it was made. */
const withNote = (note = 'Olivia, 52.5 N 13.4 E') => {
  const text = Buffer.from(`Comment\0${note}`);
  const chunk = Buffer.alloc(text.length + 12);
  chunk.writeUInt32BE(text.length, 0);
  chunk.write('tEXt', 4, 'latin1');
  text.copy(chunk, 8);
  return Buffer.concat([png(640, 400), chunk]);
};
const about = (version: string, more: object = {}) => ({
  'theme.json': JSON.stringify({
    api: 1,
    id: 'hills',
    name: 'Hills',
    version,
    author: { name: 'Olivia', url: 'https://example.org' },
    licence: 'CC-BY-4.0',
    description: 'Green hills.',
    screenshots: ['assets/desktop.png'],
    changes: [{ version, date: '2026-12-25', notes: `About ${version}` }],
    tokens: { accent: '#245edb' },
    schemes: [{ id: 'dusk', name: 'Dusk', tokens: { accent: '#884422' } }],
    ...more,
  }),
  'assets/desktop.png': withNote(),
});
const theme = (version = '1.0.0', more: object = {}, files: Record<string, string | Uint8Array> = {}) =>
  folder('hills', version, { ...about(version, more), ...files });

type Server = ReturnType<typeof server>;
async function publish({ store, publishing }: Server, files = theme()) {
  await store.install(files, 'file');
  const { digest } = await publishing.prepare('hills', { version: 'installed' }, 'olivia');
  return publishing.publish('hills', { version: 'installed' }, { digest }, 'olivia');
}

beforeEach(async () => {
  vi.stubEnv('ORBIS_VERSION', '0.9.15');
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-publishing-'));
  shop = path.join(root, 'shop');
  await fs.mkdir(shop);
  for (const name of ['one', 'two']) await fs.mkdir(path.join(root, name, 'state'), { recursive: true });
  await fs.writeFile(path.join(shop, KEY), storeKey.export({ format: 'pem', type: 'pkcs8' }));
  await fs.writeFile(list(), sealCatalogue({ version: 1, issue: 0, themes: [], withdrawn: [] }, storeKey));
  vi.stubEnv('ORBIS_THEME_CATALOGUE', pathToFileURL(list()).href);
  vi.stubEnv('ORBIS_THEME_CATALOGUE_KEY', publicKeyText(storeKey));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe('before a theme goes public', () => {
  it('shows exactly what will be public, and leaves out what the theme does not use and what pictures say about their maker', async () => {
    const one = server('one');
    await one.store.install(theme('1.0.0', {}, { 'assets/holiday.png': withNote('unused') }), 'file');
    const seen = await one.publishing.prepare('hills', { version: 'installed' }, 'olivia');
    expect(seen).toMatchObject({
      id: 'hills',
      version: '1.0.0',
      previous: null,
      publisher: { name: 'Olivia', url: 'https://example.org' },
      licence: 'CC-BY-4.0',
      notes: 'About 1.0.0',
      contents: { sounds: 0, schemes: ['Dusk'], phone: false },
      left: ['assets/holiday.png'],
      cleaned: ['assets/desktop.png'],
      found: [],
      problems: [],
    });
    expect(seen.files.map(({ name }) => name)).toEqual(['assets/desktop.png', 'assets/hills.png', 'theme.css', 'theme.json']);
    expect((await readCatalogueFile(list())).themes).toEqual([]);
    await expect(fs.stat(path.join(one.dataDir, 'state/themes/publisher.json'))).rejects.toThrow('ENOENT');

    await one.publishing.publish('hills', { version: 'installed' }, { digest: seen.digest }, 'olivia');
    const files = await readPackage(await fs.readFile(path.join(shop, 'hills-1.0.0.orbis')));
    expect([...files.keys()].sort()).toEqual(seen.files.map(({ name }) => name));
    for (const name of await fs.readdir(shop, { recursive: true }))
      if (/\.(?:orbis|png)$/.test(name)) expect((await fs.readFile(path.join(shop, name))).includes('13.4 E')).toBe(false);
  });

  it('needs an author and a licence, and sends nothing that was changed after somebody looked', async () => {
    const { store, publishing } = server('one');
    await store.install(folder(), 'file');
    const bare = await publishing.prepare('hills', { version: 'installed' }, 'olivia');
    expect(bare.problems).toEqual([expect.stringContaining('Say who made it.'), expect.stringContaining('Say what others may do with it.')]);
    const go = (digest: string) => publishing.publish('hills', { version: 'installed' }, { digest }, 'olivia');
    await expect(go(bare.digest)).rejects.toThrow('Theme hills cannot be published yet. Say who made it.');
    await store.install(theme(), 'file');
    await expect(go(bare.digest)).rejects.toThrow('changed meanwhile');
    const { digest } = await publishing.prepare('hills', { version: 'installed' }, 'olivia');
    await expect(publishing.publish('hills', { version: 'installed', notes: 'Other' }, { digest }, 'olivia')).rejects.toThrow('changed meanwhile');
    expect((await readCatalogueFile(list())).themes).toEqual([]);
  });

  it('finds names and addresses of the person, who has to confirm them', async () => {
    const { store, publishing } = server('one');
    const readme = 'Made by Anna.\nSee http://192.168.0.30 or olivia.example.org, or write to anna@example.org.';
    await store.install(theme('1.0.0', {}, { 'README.md': readme }), 'file');
    const { digest, found } = await publishing.prepare('hills', { version: 'installed' }, 'anna');
    expect(found.map(({ file, line, what, text }) => `${file} ${line} ${what}: ${text}`)).toEqual([
      'README.md 1 the name of your account: Anna',
      'README.md 2 an address at home: 192.168.0.30',
      'README.md 2 an e-mail address: anna@example.org',
      'README.md 2 the name of your account: anna',
      'README.md 2 the address of your server: olivia.example.org',
    ]);
    const go = (personal: boolean) => publishing.publish('hills', { version: 'installed' }, { digest, personal }, 'anna');
    await expect(go(false)).rejects.toThrow('confirm that it may be public');
    expect(await go(true)).toMatchObject({ published: true });
  });
});

describe('an AI app that asks', () => {
  it('sends nothing: a person sees the theme as it is now and says yes or no', async () => {
    const { store, drafts, publishing } = server('one');
    await drafts.save(theme(), 'ai');
    await expect(publishing.ask('hills', undefined, 'olivia', 'Claude')).rejects.toThrow('This theme is not installed.');
    await store.install(folder(), 'file');
    await expect(publishing.ask('hills', undefined, 'olivia', 'Claude')).rejects.toThrow('cannot be published yet. Say who made it.');
    await store.install(theme(), 'file');
    expect(await publishing.ask('hills', 'First one', 'olivia', 'Claude')).toMatchObject({ waiting: true, version: '1.0.0', notes: 'First one' });
    expect((await readCatalogueFile(list())).themes).toEqual([]);
    expect((await publishing.list()).waiting).toEqual([
      { id: 'hills', name: 'Hills', version: '1.0.0', notes: 'First one', by: 'Claude', at: expect.any(Number) },
    ]);
    expect(await publishing.asked('hills', 'olivia')).toMatchObject({ by: 'Claude', changed: false, notes: 'First one', files: expect.any(Array) });

    await store.install(theme('1.0.1'), 'file');
    const now = await publishing.asked('hills', 'olivia');
    expect(now).toMatchObject({ changed: true, version: '1.0.1' });
    await publishing.publish('hills', { version: 'installed', notes: now.notes }, { digest: now.digest }, 'olivia');
    expect((await publishing.list()).waiting).toEqual([]);
    expect((await readCatalogueFile(list())).themes[0]?.versions).toMatchObject([{ version: '1.0.1', notes: 'First one' }]);

    await store.install(theme('1.1.0'), 'file');
    await publishing.ask('hills', undefined, 'olivia', 'Claude');
    await publishing.decline('hills');
    await expect(publishing.asked('hills', 'olivia')).rejects.toThrow('Nobody asks to publish this theme any more.');
  });
});

describe('a published theme', () => {
  it('is updated and withdrawn by the server that published it, and by no other', async () => {
    const [one, two] = [server('one'), server('two')];
    expect(await publish(one)).toMatchObject({ published: true, version: '1.0.0', next: expect.stringContaining('settings backup') });
    await two.catalogue.install('hills');
    expect((await two.store.installed()).themes).toMatchObject([{ id: 'hills', version: '1.0.0', source: 'catalogue' }]);

    await expect(publish(one)).rejects.toThrow('Version 1.0.0 is already public. Give this one a higher version.');
    expect(await publish(one, theme('1.1.0'))).toMatchObject({ version: '1.1.0', next: null });
    await two.catalogue.latest({ afresh: true });
    expect(two.catalogue.updateFor('hills', '1.0.0')).toEqual({ version: '1.1.0', notes: 'About 1.1.0' });

    await two.store.remove('hills');
    await expect(publish(two, theme('2.0.0'))).rejects.toThrow('Somebody else already published a theme with the id "hills".');
    await expect(two.publishing.withdraw('hills', 'Mine now')).rejects.toThrow('did not publish');

    expect(await one.publishing.withdraw('hills', 'Broken on phones', ['1.1.0'])).toEqual({ withdrawn: ['1.1.0'] });
    await two.catalogue.latest({ afresh: true });
    expect((await two.catalogue.details('hills')).versions).toMatchObject([
      { version: '1.1.0', withdrawn: 'Broken on phones' },
      { version: '1.0.0', withdrawn: null },
    ]);
    expect((await one.publishing.list()).themes).toMatchObject([{ id: 'hills', versions: [{ version: '1.1.0' }, { version: '1.0.0' }] }]);
    await one.publishing.withdraw('hills', 'All of it');
    await expect(one.publishing.withdraw('hills', 'Again')).rejects.toThrow('withdrawn already');
    await publish(one, theme('1.2.0'));
    await two.catalogue.latest({ afresh: true });
    await two.store.remove('hills').catch(() => undefined);
    await two.catalogue.install('hills');
    expect((await two.store.installed()).themes).toMatchObject([{ version: '1.2.0' }]);
  });

  it('can be updated from another server with the key of a settings backup, which never replaces a key', async () => {
    const [one, two] = [server('one'), server('two')];
    await publish(one);
    const { saved } = await exportThemes(one.store, 7);
    if (!saved) throw new Error('nothing saved');
    const { files, notes } = await importThemes(two.store, 7, saved);
    expect(notes).toEqual([]);
    for (const { relative, data } of files) {
      const file = path.join(two.dataDir, 'state', relative);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.writeFile(file, data, { mode: 0o600 });
    }
    const again = server('two');
    await publish(again, theme('1.1.0'));
    expect((await readCatalogueFile(list())).themes[0]?.versions.map(({ version }) => version)).toEqual(['1.0.0', '1.1.0']);

    const third = server('three');
    await fs.mkdir(path.join(third.dataDir, 'state'), { recursive: true });
    await third.store.install(folder('lake', '1.0.0', about('1.0.0', { id: 'lake' })), 'file');
    const { digest } = await third.publishing.prepare('lake', { version: 'installed' }, 'olivia');
    await third.publishing.publish('lake', { version: 'installed' }, { digest }, 'olivia');
    const kept = await importThemes(third.store, 7, saved);
    expect(kept.files.some(({ relative }) => relative.endsWith('publisher.json'))).toBe(false);
    expect(kept.notes).toEqual([expect.stringContaining('has its own key for publishing')]);
  });

  it('says when the key is damaged, and only then takes a new one', async () => {
    const one = server('one');
    await publish(one);
    await expect(one.publishing.replaceKey()).rejects.toThrow('The key of this server works');
    await fs.writeFile(path.join(one.dataDir, 'state/themes/publisher.json'), '{');
    expect(await one.publishing.list()).toMatchObject({ damagedKey: true, problem: expect.stringContaining('Restore it from a settings backup') });
    await expect(publish(one, theme('1.1.0'))).rejects.toThrow('cannot read the key');
    await one.publishing.replaceKey();
    expect(await one.publishing.list()).toMatchObject({ damagedKey: false, themes: [] });
    await expect(publish(one, theme('1.1.0'))).rejects.toThrow('Somebody else already published');
  });
});

describe('the store', () => {
  it('believes nothing it was sent', async () => {
    const desk = await ThemeDesk.open(shop);
    if (!desk) throw new Error('no desk');
    const [key, other] = [generateKeyPairSync('ed25519').privateKey, generateKeyPairSync('ed25519').privateKey];
    const letter = (files: Map<string, Uint8Array>, more: object = {}, signer = key) => {
      const { bytes } = writePackage(files);
      const statement = {
        action: 'publish',
        store: desk.keyText,
        id: 'hills',
        version: '1.0.0',
        sha256: sha256Hex(bytes),
        bytes: bytes.length,
        notes: '',
      };
      return [writeLetter({ ...statement, ...more } as never, signer), bytes] as const;
    };
    const [good, bytes] = letter(theme());
    const forged = JSON.parse(good);
    for (const [wrong, reason] of [
      ['{}', 'signature'],
      [JSON.stringify({ ...forged, signed: forged.signed.replace('1.0.0', '9.0.0') }), 'signature'],
      [JSON.stringify({ ...forged, key: publicKeyText(other) }), 'signature'],
      [letter(theme(), { store: publicKeyText(other) })[0], 'another store'],
      [letter(theme(), { version: '2.0.0' })[0], 'another one than the signed one'],
    ] as const)
      await expect(desk.receive(wrong, bytes)).rejects.toThrow(reason);
    await expect(desk.receive(good, Buffer.concat([bytes, Buffer.from('x')]))).rejects.toThrow('arrived damaged');
    await expect(desk.receive(...letter(theme('1.0.0', {}, { 'run.js': 'alert(1)' })))).rejects.toThrow('Orbis does not use this file.');
    await expect(desk.receive(...letter(folder()))).rejects.toThrow('needs a licence and an author');
    expect((await readCatalogueFile(list())).issue).toBe(0);

    await desk.receive(good, bytes);
    await expect(desk.receive(good, bytes)).rejects.toThrow('already public');
    await expect(desk.receive(...letter(theme('1.1.0'), { version: '1.1.0' }, other))).rejects.toThrow('Somebody else');
    expect((await readCatalogueFile(list())).issue).toBe(1);
  });

  it('is only written to when it can take themes, and nothing is lost when it fails', async () => {
    const one = server('one');
    await one.store.install(theme(), 'file');
    const { digest } = await one.publishing.prepare('hills', { version: 'installed' }, 'olivia');
    vi.spyOn(ThemeDesk.prototype, 'receive').mockRejectedValueOnce(new Error('disk full'));
    const go = () => one.publishing.publish('hills', { version: 'installed' }, { digest }, 'olivia');
    await expect(go()).rejects.toThrow('Hills was not published. The theme store had a problem. Try again later.');
    await go();

    await fs.rm(path.join(shop, KEY));
    const closed = server('two');
    await closed.store.install(theme('3.0.0'), 'file');
    await expect(closed.publishing.prepare('hills', { version: 'installed' }, 'olivia')).rejects.toThrow('does not take themes from Orbis yet');
    vi.stubEnv('ORBIS_THEME_CATALOGUE', '');
    vi.stubEnv('ORBIS_THEME_CATALOGUE_KEY', '');
    expect(await server('two').publishing.list()).toMatchObject({ available: false, problem: 'This server has no theme store.', themes: [] });
  });
});

describe('the page of a theme', () => {
  it('has everything the store says, with pictures that stay when the store is gone', async () => {
    const [one, two] = [server('one'), server('two')];
    await publish(one, theme('1.0.0', {}, { 'README.md': 'A long story about hills.' }));
    const page = await two.catalogue.details('hills');
    expect(page).toMatchObject({
      name: 'Hills',
      publisher: { name: 'Olivia', url: 'https://example.org' },
      licence: 'CC-BY-4.0',
      description: 'Green hills.',
      about: 'A long story about hills.',
      installed: null,
      contents: { schemes: ['Dusk'], phone: false },
      pictures: [{ width: 640, height: 400 }],
      newest: { version: '1.0.0', state: 'works', notes: 'About 1.0.0', bytes: expect.any(Number) },
      versions: [{ version: '1.0.0', withdrawn: null }],
    });
    const sha256 = page.pictures[0]?.url.split('/').at(-1) ?? '';
    expect(await two.catalogue.picture('hills', sha256)).toMatchObject({ type: 'image/png' });
    expect(await two.catalogue.picture('hills', 'a'.repeat(64))).toBeNull();

    await fs.rename(shop, `${shop}-away`);
    const offline = server('two');
    expect(await offline.catalogue.list({ search: 'hils' })).toMatchObject({
      available: true,
      problem: 'The theme store cannot be reached. Try again later.',
      themes: [{ id: 'hills', newest: { version: '1.0.0' } }],
    });
    expect((await offline.catalogue.list({ search: 'ocean' })).themes).toEqual([]);
    expect(await offline.catalogue.picture('hills', sha256)).toMatchObject({ type: 'image/png' });
    await expect(offline.catalogue.install('hills')).rejects.toThrow('could not be downloaded');
  });

  it('offers older versions, says which ones need a newer Orbis, and refuses pictures that are none', async () => {
    const [one, two] = [server('one'), server('two')];
    await publish(one);
    await publish(one, theme('1.1.0'));
    const known = await readCatalogueFile(list());
    const [entry] = known.themes;
    if (!entry?.pictures?.[0] || !entry.versions[1]) throw new Error('no entry');
    entry.versions[1].orbis = '1.0.0';
    const text = Buffer.from('<script>');
    await fs.writeFile(path.join(shop, 'pictures/x.png'), text);
    entry.pictures.push({ url: 'pictures/x.png', bytes: text.length, sha256: sha256Hex(text), width: 10, height: 10 });
    known.issue++;
    await fs.writeFile(list(), sealCatalogue(known, storeKey));
    expect(await two.catalogue.details('hills')).toMatchObject({
      newest: { version: '1.0.0' },
      versions: [
        { version: '1.1.0', state: 'newer', reasons: ['It needs a newer Orbis. Update Orbis first.'] },
        { version: '1.0.0', state: 'works' },
      ],
    });
    expect(await two.catalogue.picture('hills', sha256Hex(text))).toBeNull();
    await expect(two.catalogue.install('hills', undefined, '1.1.0')).rejects.toThrow('It needs a newer Orbis.');
    await two.catalogue.install('hills', undefined, '1.0.0');
    await expect(two.catalogue.install('hills', undefined, '7.0.0')).rejects.toThrow('has no version 7.0.0 of Hills');
    expect(two.catalogue.updateFor('hills', '1.0.0')).toBeNull();
  });
});
