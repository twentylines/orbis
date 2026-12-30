import { attachment, download, inspect } from '../../../../scripts/theme-issue';
import { attachmentLimit, gistPart, gistName, gistBody, githubRepository, submissionZip, unpackSubmission } from '../theme-submission';
import { zip } from './theme-package.fixture';
import { buildStore } from '../../../../scripts/build-theme-store';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { sha256Hex } from '@/common/values';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportThemes, importThemes, isThemesState } from '../theme-export';
import { maximumCatalogue, openCatalogue } from '../theme-catalogue-schema';
import { sealCatalogue } from '../theme-catalogue-writer';
import { ThemeCatalogueService } from '../theme-catalogue.service';
import { createStore, post, stopTheme, takeIn } from '../theme-desk';
import { ThemeDraftsService } from '../theme-drafts.service';
import { readPackage, writePackage } from '../theme-files';
import { publicKeyText, writeLetter } from '../theme-publication';
import { ThemePublishingService } from '../theme-publishing.service';
import { ThemeStoreService } from '../theme-store.service';
import { ogg } from './sound.fixture';
import { asZip, folder, png, replacing } from './theme-package.fixture';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

let root: string;
let shop: string;
const storeKey = generateKeyPairSync('ed25519').privateKey;
const logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as LoggerService;
const list = () => path.join(shop, 'catalogue.json');
async function readList() {
  const catalogue = openCatalogue(await fs.readFile(list()), storeKey);
  if (!catalogue) throw new Error('not signed');
  return catalogue;
}
/** What the people of the store do: everything in the inbox has to be right. */
const accept = async () => expect((await takeIn(shop, storeKey)).map(({ refusal }) => refusal)).not.toContainEqual(expect.any(String));

const server = (name: string) => {
  const directories = { dataDir: path.join(root, name) };
  const get = (key: string) =>
    key === 'jwtSecret' ? 'secret-for-tests' : key === 'directories' ? directories : { domain: 'olivia.example.org', localDomain: 'tipi.local' };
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
async function installOffer({ catalogue }: Server, id: string) {
  const { newest } = await catalogue.details(id);
  if (!newest) throw new Error('No offer');
  return catalogue.install(id, newest);
}
async function publish({ store, publishing }: Server, files = theme()) {
  await store.install(files, 'file', await replacing(store));
  const { digest } = await publishing.prepare('hills', { version: 'installed' }, 'olivia');
  const sent = await publishing.publish('hills', { version: 'installed' }, { digest }, 'olivia');
  await accept();
  return sent;
}

beforeEach(async () => {
  vi.stubEnv('ORBIS_VERSION', '0.9.15');
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-publishing-'));
  shop = path.join(root, 'shop');
  await createStore(shop, storeKey);
  for (const name of ['one', 'two']) await fs.mkdir(path.join(root, name, 'state'), { recursive: true });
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
    expect((await readList()).themes).toEqual([]);
    await expect(fs.stat(path.join(one.dataDir, 'state/themes/publisher.json'))).rejects.toThrow('ENOENT');

    await one.publishing.publish('hills', { version: 'installed' }, { digest: seen.digest }, 'olivia');
    expect((await one.publishing.list()).sent).toEqual([{ action: 'publish', id: 'hills', versions: ['1.0.0'] }]);
    expect((await readList()).themes).toEqual([]);
    await accept();
    expect((await one.publishing.list()).sent).toEqual([]);
    const files = await readPackage(await fs.readFile(path.join(shop, 'themes/hills/hills-1.0.0.orbis')));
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
    await store.install(theme(), 'file', await replacing(store));
    await expect(go(bare.digest)).rejects.toThrow('changed meanwhile');
    const { digest } = await publishing.prepare('hills', { version: 'installed' }, 'olivia');
    await expect(publishing.publish('hills', { version: 'installed', notes: 'Other' }, { digest }, 'olivia')).rejects.toThrow('changed meanwhile');
    expect((await readList()).themes).toEqual([]);
  });

  it('gives drawings back as text and finds private words in them', async () => {
    const { drafts, publishing } = server('one');
    const drawing = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><title>192.168.1.4</title><path d="M0 0h8v8z"/></svg>';
    const files = theme('1.0.0', { icons: { 'page.home': 'assets/home.svg' } }, { 'assets/home.svg': drawing });
    expect(await drafts.save(files, 'ai')).toMatchObject({ saved: true, ok: true });
    const { files: texts, others } = await drafts.texts('hills', 'draft');
    expect(texts['assets/home.svg']).toBe(drawing);
    expect(others.map(({ name }) => name)).not.toContain('assets/home.svg');
    const { found } = await publishing.prepare('hills', { version: 'draft' }, '');
    expect(found).toMatchObject([{ file: 'assets/home.svg', text: '192.168.1.4', what: 'an address at home' }]);
  });

  it('keeps private notes out and asks before sharing Ogg comments', async () => {
    const { store, publishing } = server('one');
    const file = 'assets/login.ogg';
    const sound = ogg();
    sound.write('COMMENT=private', sound.length - 20);
    await store.install(
      theme(
        '1.0.0',
        { sounds: { 'session.login': file } },
        {
          'README.private.txt': 'private',
          'LICENSE.local': 'private',
          'README.txt': 'public',
          [file]: sound,
        },
      ),
      'file',
    );
    const wish = { version: 'installed' } as const;
    const { digest, found, left, files } = await publishing.prepare('hills', wish, '');
    expect(left).toEqual(['LICENSE.local', 'README.private.txt']);
    expect(files.map(({ name }) => name)).toContain('README.txt');
    expect(found).toMatchObject([{ file, what: 'possible private comments' }]);
    await expect(publishing.publish('hills', wish, { digest }, '')).rejects.toThrow('Ogg sounds');
    expect((await publishing.publish('hills', wish, { digest, personal: true }, '')).sent).toBe(true);
  });

  it('bounds documentation and stops after twenty privacy findings across the package and notes', async () => {
    const { store, publishing } = server('one');
    const limit = 256 * 1024;
    const long = 'x'.repeat(limit);
    await expect(store.install(theme('1.0.0', {}, { 'README.md': `${long}x` }), 'file')).rejects.toThrow('256 KB');
    await store.install(theme('1.0.0', {}, { LICENSE: long, 'README.md': 'private '.repeat(30000), 'README.txt': 'private' }), 'file');
    const { found } = await publishing.ask('hills', 'private', 'private', 'agent');
    expect(found).toHaveLength(20);
    expect(found.every(({ file }) => file === 'README.md')).toBe(true);
  });

  it('finds names and addresses of the person, who has to confirm them', async () => {
    const { store, publishing } = server('one');
    const readme = 'Made by Anna.\nSee http://192.168.1.30 or olivia.example.org, or write to anna@example.org.';
    await store.install(theme('1.0.0', {}, { 'README.md': readme }), 'file');
    const { digest, found } = await publishing.prepare('hills', { version: 'installed' }, 'anna');
    expect(found.map(({ file, line, what, text }) => `${file} ${line} ${what}: ${text}`)).toEqual([
      'README.md 1 the name of your account: Anna',
      'README.md 2 an address at home: 192.168.1.30',
      'README.md 2 an e-mail address: anna@example.org',
      'README.md 2 the name of your account: anna',
      'README.md 2 the address of your server: olivia.example.org',
    ]);
    const go = (personal: boolean) => publishing.publish('hills', { version: 'installed' }, { digest, personal }, 'anna');
    await expect(go(false)).rejects.toThrow('confirm that it may be public');
    expect(await go(true)).toMatchObject({ sent: true });
  });
});

describe('an AI app that asks', () => {
  it('invalidates an identical approval on decline, replacement and completion', async () => {
    const { store, publishing } = server('one');
    await store.install(theme(), 'file');
    const ask = async () => {
      await publishing.ask('hills', 'same', '', 'agent');
      return (await publishing.asked('hills', '')).digest;
    };
    const approve = (digest: string) => publishing.publish('hills', { version: 'installed', notes: 'same' }, { digest }, '');
    const first = await ask();
    await publishing.decline('hills');
    await expect(approve(first)).rejects.toThrow('request');
    const second = await ask();
    const third = await ask();
    await expect(approve(second)).rejects.toThrow('request');
    expect(await fs.readdir(path.join(shop, 'inbox'))).toEqual([]);
    expect((await approve(third)).sent).toBe(true);
    await expect(approve(third)).rejects.toThrow('request');
  });

  it('sends nothing: a person sees the theme as it is now and says yes or no', async () => {
    const { store, drafts, publishing } = server('one');
    await drafts.save(theme(), 'ai');
    await expect(publishing.ask('hills', undefined, 'olivia', 'Claude')).rejects.toThrow('This theme is not installed.');
    await store.install(folder(), 'file');
    await expect(publishing.ask('hills', undefined, 'olivia', 'Claude')).rejects.toThrow('cannot be published yet. Say who made it.');
    await store.install(theme(), 'file', await replacing(store));
    expect(await publishing.ask('hills', 'First one', 'olivia', 'Claude')).toMatchObject({ waiting: true, version: '1.0.0', notes: 'First one' });
    expect((await readList()).themes).toEqual([]);
    expect((await publishing.list()).waiting).toEqual([
      { id: 'hills', name: 'Hills', version: '1.0.0', notes: 'First one', by: 'Claude', at: expect.any(Number) },
    ]);
    expect(await publishing.asked('hills', 'olivia')).toMatchObject({ by: 'Claude', changed: false, notes: 'First one', files: expect.any(Array) });

    await store.install(theme('1.0.1'), 'file', await replacing(store));
    const now = await publishing.asked('hills', 'olivia');
    expect(now).toMatchObject({ changed: true, version: '1.0.1' });
    await publishing.publish('hills', { version: 'installed', notes: now.notes }, { digest: now.digest }, 'olivia');
    await accept();
    expect((await publishing.list()).waiting).toEqual([]);
    expect((await readList()).themes[0]?.versions).toMatchObject([{ version: '1.0.1', notes: 'First one' }]);

    await store.install(theme('1.1.0'), 'file', await replacing(store));
    await publishing.ask('hills', undefined, 'olivia', 'Claude');
    await publishing.decline('hills');
    await expect(publishing.asked('hills', 'olivia')).rejects.toThrow('Nobody asks to publish this theme any more.');
  });
});

describe('a published theme', () => {
  it('is updated and withdrawn by the server that published it, and by no other', async () => {
    const [one, two] = [server('one'), server('two')];
    expect(await publish(one)).toMatchObject({ sent: true, version: '1.0.0', next: expect.stringContaining('settings backup') });
    await installOffer(two, 'hills');
    expect((await two.store.installed()).themes).toMatchObject([{ id: 'hills', version: '1.0.0', source: 'catalogue' }]);

    await expect(publish(one)).rejects.toThrow('Version 1.0.0 is already public. Give this one a higher version.');
    expect(await publish(one, theme('1.1.0'))).toMatchObject({ version: '1.1.0', next: null });
    await two.catalogue.latest({ afresh: true });
    expect(two.catalogue.updateFor((await two.store.installed()).themes[0])).toMatchObject({ version: '1.1.0', notes: 'About 1.1.0' });

    await two.store.remove('hills');
    await expect(publish(two, theme('2.0.0'))).rejects.toThrow('Somebody else already published a theme with the id "hills".');
    await expect(two.publishing.withdraw('hills', 'Mine now')).rejects.toThrow('did not publish');

    expect(await one.publishing.withdraw('hills', 'Broken on phones', ['1.1.0'])).toEqual({ sent: true, versions: ['1.1.0'] });
    await accept();
    await two.catalogue.latest({ afresh: true });
    expect((await two.catalogue.details('hills')).versions).toMatchObject([
      { version: '1.1.0', withdrawn: 'Broken on phones' },
      { version: '1.0.0', withdrawn: null },
    ]);
    expect((await one.publishing.list()).themes).toMatchObject([{ id: 'hills', versions: [{ version: '1.1.0' }, { version: '1.0.0' }] }]);
    await one.publishing.withdraw('hills', 'All of it');
    await accept();
    await expect(one.publishing.withdraw('hills', 'Again')).rejects.toThrow('withdrawn already');
    await publish(one, theme('1.2.0'));
    await two.catalogue.latest({ afresh: true });
    await two.store.remove('hills').catch(() => undefined);
    await installOffer(two, 'hills');
    expect((await two.store.installed()).themes).toMatchObject([{ version: '1.2.0' }]);
  });

  it('keeps the choice when a different local copy has the same id and version', async () => {
    const [one, two] = [server('one'), server('two')];
    await one.store.install(theme(), 'file');
    await two.store.install(folder(), 'file');
    await two.store.install(folder('lake'), 'file');
    await one.store.choose(7, { theme: 'hills' });
    await two.store.choose(7, { theme: 'lake' });
    const { saved } = await exportThemes(one.store, 7);
    if (!saved) throw new Error('nothing saved');
    const { files, notes } = await importThemes(two.store, 7, saved);
    expect(files.map(({ relative }) => relative)).toEqual(['themes/withdrawals.json', 'themes/installed.json']);
    expect(notes.join(' ')).toContain('your account stayed the same');
  });

  it('takes a backup of an older Orbis with its own look for the sign-in page, and leaves that look out', async () => {
    const [one, two] = [server('one'), server('two')];
    await one.store.install(theme(), 'file');
    await one.store.choose(7, { theme: 'hills' });
    const { saved } = await exportThemes(one.store, 7);
    if (!saved) throw new Error('nothing saved');
    expect(saved.state.signIn).toEqual({ theme: null, mode: null, scheme: null });
    const older = { ...saved, state: { ...saved.state, signIn: { theme: 'hills', mode: null, scheme: null } } };
    expect(isThemesState(older.state)).toBe(true);
    const { files, notes } = await importThemes(two.store, 7, older);
    expect(notes).toEqual([]);
    expect(files.map(({ relative }) => relative).slice(1)).toEqual(['themes/withdrawals.json', 'themes/installed.json', 'themes/accounts/7.json']);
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
    expect((await readList()).themes[0]?.versions.map(({ version }) => version)).toEqual(['1.0.0', '1.1.0']);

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
  const [key, other] = [generateKeyPairSync('ed25519').privateKey, generateKeyPairSync('ed25519').privateKey];
  const statement = (bytes: Buffer, more: object = {}) =>
    ({
      action: 'publish',
      store: publicKeyText(storeKey),
      id: 'hills',
      version: '1.0.0',
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
      notes: '',
      ...more,
    }) as Parameters<typeof writeLetter>[0];
  /** Puts it there without asking Orbis, as anybody could. */
  async function drop(letter: string, bytes?: Buffer, name = 'sent') {
    await fs.writeFile(path.join(shop, 'inbox', `${name}.json`), letter);
    if (bytes) await fs.writeFile(path.join(shop, 'inbox', `${name}.orbis`), bytes);
  }
  const inbox = () => fs.readdir(path.join(shop, 'inbox'));

  it('accepts the same HTTPS addresses as the theme checker', async () => {
    const { bytes } = writePackage(theme('1.0.0', { website: 'HTTPS://example.org' }));
    await drop(writeLetter(statement(bytes), key), bytes);
    expect((await takeIn(shop, null))[0]?.refusal).toBeNull();
    await accept();
    expect((await readList()).themes[0]?.website).toBe('HTTPS://example.org');
  });

  it('reserves room for withdrawals, refuses a full list before writing files and never signs an oversized envelope', async () => {
    const value = await readList();
    const entry = { id: 'old', reason: '界'.repeat(500) };
    const size = Buffer.byteLength(JSON.stringify(entry)) + 9;
    value.withdrawn = Array.from({ length: Math.floor((maximumCatalogue - 30000) / size) }, () => entry);
    const text = sealCatalogue(value, storeKey);
    expect(Buffer.byteLength(text)).toBeGreaterThan(maximumCatalogue - 65536);
    await fs.writeFile(list(), text);
    const { bytes } = writePackage(theme());
    await drop(writeLetter(statement(bytes), key), bytes);
    for (const signer of [null, storeKey]) expect((await takeIn(shop, signer))[0]?.refusal).toContain('list is full');
    expect(await fs.readdir(shop)).not.toContain('themes');
    expect(await fs.readdir(shop)).not.toContain('pictures');
    expect(await fs.readFile(list(), 'utf8')).toBe(text);
    value.withdrawn.push(...Array.from({ length: 50 }, () => entry));
    expect(() => sealCatalogue(value, storeKey)).toThrow('list is full');
  });

  it('believes nothing it was sent, and says the same before and after', async () => {
    const good = writePackage(theme()).bytes;
    const letter = writeLetter(statement(good), key);
    const forged = JSON.parse(letter);
    const packed = (files: Map<string, Uint8Array>) => {
      const { bytes } = writePackage(files);
      return [writeLetter(statement(bytes), key), bytes] as const;
    };
    const byHand = asZip(theme());
    for (const [wrong, bytes, reason] of [
      ['{}', good, 'signature'],
      [JSON.stringify({ ...forged, signed: forged.signed.replace('1.0.0', '9.0.0') }), good, 'signature'],
      [JSON.stringify({ ...forged, key: publicKeyText(other) }), good, 'signature'],
      [writeLetter(statement(good, { store: publicKeyText(other) }), key), good, 'another store'],
      [writeLetter(statement(good, { version: '2.0.0' }), key), good, 'another one than the signed one'],
      [letter, Buffer.concat([good, Buffer.from('x')]), 'arrived damaged'],
      [letter, undefined, 'The theme itself is missing.'],
      [writeLetter(statement(byHand), key), byHand, 'Orbis did not pack this theme.'],
      [...packed(theme('1.0.0', {}, { 'run.js': 'alert(1)' })), 'Orbis does not use this file.'],
      [...packed(theme('1.0.0', { api: 2 })), 'Update Orbis first'],
      [...packed(folder()), 'needs a licence and an author'],
    ] as const) {
      await drop(wrong, bytes);
      for (const signer of [null, storeKey]) expect((await takeIn(shop, signer))[0]?.refusal).toContain(reason);
      expect(await inbox()).toEqual([]);
    }
    expect(await readList()).toMatchObject({ issue: 0, themes: [] });
    for (const name of ['lonely.orbis', 'notes.txt', '.gitkeep']) await fs.writeFile(path.join(shop, 'inbox', name), 'x');
    expect((await takeIn(shop, null)).map(({ about }) => about).sort()).toEqual(['lonely.orbis', 'notes.txt']);
    expect(await takeIn(shop, storeKey)).toEqual([]);
    expect(await inbox()).toHaveLength(3);
  });

  it('never lets a public version change, neither by sending it again nor in the folder', async () => {
    await drop(...[writeLetter(statement(writePackage(theme()).bytes), key), writePackage(theme()).bytes]);
    expect(await takeIn(shop, null)).toEqual([{ name: 'sent', about: 'hills 1.0.0', refusal: null }]);
    expect(await readList()).toMatchObject({ issue: 0, themes: [] });
    await accept();
    const { bytes } = writePackage(theme('1.0.0', { description: 'Something else' }));
    await drop(writeLetter(statement(bytes), key), bytes);
    expect((await takeIn(shop, null))[0]?.refusal).toContain('Version 1.0.0 is already public.');
    const next = writePackage(theme('1.1.0')).bytes;
    await drop(writeLetter(statement(next, { version: '1.1.0' }), other), next);
    expect((await takeIn(shop, storeKey))[0]?.refusal).toContain('Somebody else already published');
    expect((await readList()).issue).toBe(1);

    await expect(takeIn(shop, other)).rejects.toThrow('This is the key of another store.');
    const file = path.join(shop, 'themes/hills/hills-1.0.0.orbis');
    const kept = await fs.readFile(file);
    await fs.writeFile(file, bytes);
    await expect(takeIn(shop, null)).rejects.toThrow('themes/hills/hills-1.0.0.orbis was changed.');
    await fs.rm(file);
    await expect(takeIn(shop, storeKey)).rejects.toThrow('themes/hills/hills-1.0.0.orbis is missing.');
    await fs.writeFile(file, kept);
    const known = await readList();
    await fs.writeFile(list(), sealCatalogue({ ...known, themes: [] }, other));
    await expect(takeIn(shop, storeKey)).rejects.toThrow('was not signed with the key');
  });

  it('takes several at once in the right order, and one that is wrong stops no other', async () => {
    const send = (version: string, signer = key) => {
      const { bytes } = writePackage(theme(version));
      return post(shop, writeLetter(statement(bytes, { version }), signer), bytes);
    };
    await send('1.10.0');
    await send('1.9.0');
    await send('2.0.0', other);
    await post(shop, writeLetter({ action: 'withdraw', store: publicKeyText(storeKey), id: 'hills', versions: ['1.9.0'], reason: 'Too green' }, key));
    expect((await takeIn(shop, storeKey)).map(({ about, refusal }) => [about, refusal === null])).toEqual([
      ['hills 1.9.0', true],
      ['hills 1.10.0', true],
      ['hills 2.0.0', false],
      ['hills without 1.9.0', true],
    ]);
    expect(await readList()).toMatchObject({
      withdrawn: [{ versions: ['1.9.0'] }],
      themes: [{ versions: [{ version: '1.9.0' }, { version: '1.10.0' }] }],
    });

    await stopTheme(shop, storeKey, 'hills', 'Copied from somebody');
    await send('3.0.0');
    expect((await takeIn(shop, null))[0]?.refusal).toBe('The store withdrew this theme: Copied from somebody');
  });

  it('is only written to when it can take themes, and nothing is lost when it fails', async () => {
    const one = server('one');
    await one.store.install(theme(), 'file');
    const { digest } = await one.publishing.prepare('hills', { version: 'installed' }, 'olivia');
    const go = () => one.publishing.publish('hills', { version: 'installed' }, { digest }, 'olivia');
    await fs.chmod(path.join(shop, 'inbox'), 0o500);
    await expect(go()).rejects.toThrow('Hills was not sent. The theme store had a problem. Try again later.');
    await fs.chmod(path.join(shop, 'inbox'), 0o700);
    await go();

    await fs.rm(path.join(shop, 'inbox'), { recursive: true });
    const closed = server('two');
    await closed.store.install(theme('3.0.0'), 'file');
    await expect(closed.publishing.prepare('hills', { version: 'installed' }, 'olivia')).rejects.toThrow('does not take themes from Orbis yet');
    vi.stubEnv('ORBIS_THEME_CATALOGUE', '');
    vi.stubEnv('ORBIS_THEME_CATALOGUE_KEY', '');
    expect(await server('two').publishing.list()).toMatchObject({ available: false, problem: 'This server has no theme store.', themes: [] });
  });
});

describe('the whole way', () => {
  const backend = path.resolve(import.meta.dirname, '../../../..');
  const script = (...words: string[]) => promisify(execFile)('bun', ['scripts/theme-store.ts', ...words], { cwd: backend });
  const paper = (version: string, accent: string) =>
    new Map(
      Object.entries({
        'theme.json': JSON.stringify({
          api: 1,
          id: 'paper-boat',
          name: 'Paper boat',
          version,
          author: { name: 'Mira' },
          licence: 'CC0-1.0',
          description: 'Folded paper on still water.',
          changes: [{ version, date: '2026-12-25', notes: `The water is ${accent}.` }],
          tokens: { accent },
        }),
        'theme.css': '[part="wallpaper"] { background: var(--accent) }',
      }).map(([name, text]) => [name, Buffer.from(text)]),
    );

  it('leads from the draft of an AI to another server, an update and a withdrawal, with the script of the store in between', async () => {
    const folder = path.join(root, 'real');
    const { stdout } = await script('create', folder);
    expect(await fs.readdir(folder)).not.toContain('store-key.pem');
    expect((await fs.stat(`${folder}-key.pem`)).mode & 0o777).toBe(0o600);
    for (const line of stdout.trim().split('\n')) vi.stubEnv(line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1));
    const [maker, reader] = [server('one'), server('two')];
    const look = () => reader.catalogue.latest({ afresh: true });

    const makePublic = async (files: Map<string, Uint8Array>) => {
      const draft = await maker.drafts.save(files, 'ai');
      if (!draft.saved) throw new Error('not saved');
      await expect(maker.publishing.ask('paper-boat', undefined, 'olivia', 'Claude')).rejects.toThrow();
      await maker.drafts.approve('paper-boat', draft.digest, (await replacing(maker.store, 'paper-boat')).replace);
      await maker.publishing.ask('paper-boat', undefined, 'olivia', 'Claude');
      expect((await maker.publishing.list()).sent).toEqual([]);
      const { digest, notes } = await maker.publishing.asked('paper-boat', 'olivia');
      await maker.publishing.publish('paper-boat', { version: 'installed', notes }, { digest }, 'olivia');
    };

    await makePublic(paper('1.0.0', '#3a7ca5'));
    expect((await script('check', folder)).stdout).toBe('paper-boat 1.0.0: fine\n');
    await look();
    await expect(installOffer(reader, 'paper-boat')).rejects.toThrow('does not have this theme');
    expect((await script('accept', folder)).stdout).toBe('paper-boat 1.0.0: now public\n');
    await look();
    await installOffer(reader, 'paper-boat');
    expect((await reader.store.installed()).themes).toMatchObject([{ id: 'paper-boat', version: '1.0.0', source: 'catalogue' }]);

    await makePublic(paper('1.1.0', '#81c3d7'));
    await script('accept', folder);
    await look();
    expect(reader.catalogue.updateFor((await reader.store.installed()).themes[0])).toMatchObject({
      version: '1.1.0',
      notes: 'The water is #81c3d7.',
    });
    await installOffer(reader, 'paper-boat');

    await maker.publishing.withdraw('paper-boat', 'The water is too bright.', ['1.1.0']);
    await script('accept', folder);
    await look();
    expect((await reader.store.installed()).themes).toMatchObject([{ version: '1.1.0', withdrawn: { reason: 'The water is too bright.' } }]);
    expect(await reader.catalogue.details('paper-boat')).toMatchObject({ newest: { version: '1.0.0' } });

    await fs.writeFile(path.join(folder, 'themes/paper-boat/paper-boat-1.0.0.orbis'), 'other');
    await expect(script('check', folder)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('was changed.') });
  }, 60_000);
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
      problem: 'The theme store cannot be reached.',
      themes: [{ id: 'hills', newest: { version: '1.0.0' } }],
    });
    expect((await offline.catalogue.list({ search: 'ocean' })).themes).toEqual([]);
    expect(await offline.catalogue.picture('hills', sha256)).toMatchObject({ type: 'image/png' });
    await expect(installOffer(offline, 'hills')).rejects.toThrow('could not be downloaded');
  });

  it('offers older versions, says which ones need a newer Orbis, and refuses pictures that are none', async () => {
    const [one, two] = [server('one'), server('two')];
    await publish(one);
    await publish(one, theme('1.1.0'));
    const known = await readList();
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
    await expect(two.catalogue.install('hills', { version: '1.1.0', sha256: entry.versions[1].package.sha256 })).rejects.toThrow('offer changed');
    await installOffer(two, 'hills');
    expect(two.catalogue.updateFor((await two.store.installed()).themes[0])).toBeNull();
  });
});

it('builds reproducible releases and refuses private text and changes to published packages', async () => {
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  const write = (version: string, description = '') =>
    fs.writeFile(
      path.join(source, 'theme.json'),
      JSON.stringify({ api: 1, id: 'hills', name: 'Hills', author: 'Orbis', licence: 'MIT', version, description, tokens: { accent: '#245edb' } }),
    );
  const build = (where = shop) => buildStore(where, storeKey, '2026-12-25', [source]);
  await write('1.0.0', '192.168.1.4');
  await expect(build()).rejects.toThrow('address at home');
  await write('1.0.0', 'Green');
  await build();
  const first = await fs.readFile(list());
  const pack = path.join(shop, 'themes/hills/hills-1.0.0.orbis');
  const before = await fs.stat(pack);
  await build();
  expect(await fs.readFile(list())).toEqual(first);
  const other = path.join(root, 'same');
  await build(other);
  expect(await fs.readFile(path.join(other, 'catalogue.json'))).toEqual(first);
  await write('1.0.0', 'Changed');
  await expect(build()).rejects.toThrow('higher version');
  await write('1.1.0', 'Changed');
  await build();
  expect((await readList()).themes[0]?.versions.map(({ version }) => version)).toEqual(['1.0.0', '1.1.0']);
  expect((await fs.stat(pack)).ino).toBe(before.ino);
});

describe('GitHub theme submissions', () => {
  const body = '### Theme ZIP\r\n\r\n[orbis-theme.zip](https://github.com/user-attachments/files/123/orbis-theme.zip)';
  const repository = 'twentylines/orbis-themes';
  const raw = `https://raw.githubusercontent.com/${repository}/main/catalogue.json`;
  const signer = generateKeyPairSync('ed25519').privateKey;
  const parcel = (version = '1.0.0', key = signer, id = 'hills', name = 'Hills') => {
    const { bytes } = writePackage(theme(version, { name }));
    return submissionZip(
      writeLetter(
        {
          action: 'publish',
          id,
          version,
          bytes: bytes.length,
          sha256: sha256Hex(bytes),
          store: publicKeyText(storeKey),
          notes: '@everyone <script>https://evil.test</script>',
        },
        key,
      ),
      bytes,
    );
  };

  it('takes one original ZIP from GitHub and refuses redirects outside attachment storage', async () => {
    expect(githubRepository(new URL(raw))).toBe(repository);
    expect(githubRepository(new URL('https://twentylines.github.io/orbis-themes/catalogue.json'))).toBe(repository);
    expect(githubRepository(new URL(raw.replace('.com/', '.com.invalid/')))).toBeNull();
    expect(attachment(body)).toContain('github.com/user-attachments/');
    for (const wrong of [body + body, body.replace('github.com', 'github.com.evil'), body.replace('123', '..'), body.replace('files', 'other')])
      expect(() => attachment(wrong)).toThrow();
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      fetch.mockResolvedValueOnce(Response.redirect('https://example.com/private'));
      await expect(download(body)).rejects.toThrow('could not supply');
      fetch.mockResolvedValueOnce(new Response('', { headers: { 'content-length': String(attachmentLimit + 1) } }));
      await expect(download(body)).rejects.toThrow('25 MB');
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      fetch.mockRestore();
    }
    const good = parcel();
    const { read, bytes } = unpackSubmission(good);
    const letter = { name: 'letter.json', data: writeLetter(read.statement, signer) };
    if (!bytes) throw new Error('Missing package');
    const pack = { name: 'theme.orbis', data: bytes };
    for (const wrong of [
      zip([{ ...letter, name: '../evil.txt' }, pack]),
      zip([letter, { ...pack, mode: 0o120777 }]),
      zip([letter, pack, { name: '.extra' }]),
      zip([letter, { ...pack, deflate: true, claimed: 0xffffffff }]),
      zip([letter, { ...pack, deflate: true, data: Buffer.alloc(attachmentLimit + 1) }]),
      good.subarray(0, -1),
      Buffer.alloc(attachmentLimit + 1),
    ])
      expect(() => unpackSubmission(wrong)).toThrow();
    await expect(inspect(shop, parcel('1.0.0', signer, 'other'), root)).rejects.toThrow('another one');
    await inspect(shop, good, shop, storeKey);
    await expect(inspect(shop, parcel('0.9.0'), root)).rejects.toThrow('higher version');
    await expect(inspect(shop, parcel('2.0.0', generateKeyPairSync('ed25519').privateKey), root)).rejects.toThrow('Somebody else');
    await expect(
      inspect(
        shop,
        submissionZip(
          writeLetter({ action: 'withdraw', id: 'hills', versions: ['1.0.0', '2.0.0'], reason: 'x', store: publicKeyText(storeKey) }, signer),
        ),
        root,
      ),
    ).rejects.toThrow('not public');
  });

  it('reports the GitHub size limit before signing', async () => {
    vi.stubEnv('ORBIS_THEME_CATALOGUE', raw);
    const { catalogue, store, publishing } = server('one');
    vi.spyOn(catalogue, 'latest').mockImplementation(readList);
    const screenshots = Array.from({ length: 7 }, (_, i) => `assets/${i}.png`);
    const picture = png(640, 400, 3800000);
    picture.writeUInt32BE(3800000 - 12, 33);
    picture.write('IDAT', 37);
    await store.install(theme('1.0.0', { screenshots }, Object.fromEntries(screenshots.map((file) => [file, picture]))), 'file');
    const wish = { version: 'installed' } as const;
    const { digest, problems } = await publishing.prepare('hills', wish, '');
    expect(problems).toContainEqual(expect.stringContaining('25 MB'));
    await expect(publishing.publish('hills', wish, { digest }, '')).rejects.toThrow('25 MB');
  });

  it('hands over a repeatable download, then follows publication and withdrawal through the signed catalogue', async () => {
    vi.stubEnv('ORBIS_THEME_CATALOGUE', raw);
    const remote = () => {
      const local = server('one');
      vi.spyOn(local.catalogue, 'latest').mockImplementation(readList);
      return local;
    };
    const { store, publishing } = remote();
    await store.install(theme(), 'file');
    const wish = { version: 'installed' } as const;
    const prepared = await publishing.prepare('hills', wish, 'olivia');
    expect(prepared.github).toBe(true);
    const { submission } = await publishing.publish('hills', wish, { digest: prepared.digest }, 'olivia');
    if (!submission) throw new Error('Missing handoff');
    expect(submission.submit).toBe(`https://github.com/${repository}/issues/new?template=theme.yml&title=hills%201.0.0`);
    const again = remote().publishing;
    expect((await again.list()).sent).toEqual([{ action: 'publish', id: 'hills', versions: ['1.0.0'], submission }]);
    const file = await again.download(submission.digest);
    expect(sha256Hex(file)).toBe(submission.digest);
    expect(unpackSubmission(file).bytes).toHaveLength(prepared.size);
    await inspect(shop, file, shop, storeKey);
    expect(await again.list()).toMatchObject({ github: true, sent: [], themes: [{ id: 'hills' }] });
    const stop = await again.withdraw('hills', 'Done');
    if (!stop.submission) throw new Error('Missing withdrawal');
    const withdrawal = await again.download(stop.submission.digest);
    expect(unpackSubmission(withdrawal).bytes).toBeNull();
    expect((await again.list()).sent).toMatchObject([{ action: 'withdraw' }]);
    await inspect(shop, withdrawal, shop, storeKey);
    expect(await again.list()).toMatchObject({ sent: [], themes: [{ versions: [{ withdrawn: 'Done' }] }] });
    await expect(again.download('../publisher.json')).rejects.toThrow();
  });

  it('signs in once, recovers a lost issue response, corrects that issue and removes accepted gists', async () => {
    vi.stubEnv('ORBIS_THEME_CATALOGUE', raw);
    vi.stubEnv('ORBIS_THEME_GITHUB_CLIENT_ID', 'app-test');
    const make = () => {
      const one = server('one');
      vi.spyOn(one.catalogue, 'latest').mockImplementation(readList);
      return one;
    };
    const user = { login: 'anna', id: 32 };
    const issues: { number: number; body: string; user: typeof user; labels: { name: string }[] }[] = [];
    const gists = new Map<string, Record<string, { content: string; truncated: boolean }>>();
    const auth: string[] = [];
    let polls = 0;
    let now = Date.now();
    let revision = 0;
    let lost = true;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const calls = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const { pathname, host } = new URL(String(url));
      const method = init?.method ?? 'GET';
      const data = JSON.parse(String(init?.body ?? '{}'));
      if (host === 'github.com') {
        auth.push(JSON.stringify(data));
        if (pathname === '/login/device/code')
          return Response.json({ user_code: 'ABCD-EFGH', device_code: 'private-code', expires_in: 900, interval: 5 });
        if (++polls === 1) return Response.json({ error: 'authorization_pending' });
        if (polls === 2) return Response.json({ error: 'slow_down' });
        return Response.json({
          access_token: `access-${polls}`,
          refresh_token: `refresh-${polls}`,
          expires_in: 3600,
          refresh_token_expires_in: 18000,
        });
      }
      if (host !== 'api.github.com' || init?.redirect !== 'error') throw new Error('Unexpected host');
      const token = new Headers(init?.headers).get('authorization');
      if (pathname.startsWith('/gists/') && method === 'GET' && !token) {
        const [, , id, sha] = pathname.split('/');
        if (!id || sha !== String(revision).padStart(40, '0')) throw new Error('Not pinned');
        return Response.json({ owner: user, id, files: gists.get(id) });
      }
      if (token !== `Bearer access-${polls}`) return new Response(null, { status: 401 });
      if (pathname === '/user') return Response.json(user);
      if (pathname.startsWith('/gists')) {
        const id = pathname.split('/')[2] || String(++revision).padStart(32, 'a');
        if (method === 'DELETE') {
          gists.delete(id);
          return new Response(null, { status: 204 });
        }
        if (method === 'PATCH') revision++;
        gists.set(
          id,
          Object.fromEntries(
            Object.entries(data.files as Record<string, { content: string }>).map(([name, file]) => [name, { ...file, truncated: false }]),
          ),
        );
        return Response.json({ owner: user, id, history: [{ version: String(revision).padStart(40, '0') }] });
      }
      if (!pathname.startsWith(`/repos/${repository}/issues`)) throw new Error('Wrong repository');
      const item = issues[Number(pathname.split('/').at(-1)) - 1];
      if (method === 'GET') return Response.json(item ?? (lost ? [] : issues));
      if (method === 'PATCH' && item) {
        item.body = data.body;
        return Response.json(item);
      }
      const issue = { number: issues.length + 1, user, body: data.body, labels: [] };
      issues.push(issue);
      if (lost) throw new Error('lost access-3');
      return Response.json(issue);
    });
    try {
      const { store, publishing, dataDir } = make();
      await store.install(theme(), 'file');
      expect(await publishing.connection(1)).toEqual({ available: true, login: null, problem: null });
      expect(calls).not.toHaveBeenCalled();
      expect(await publishing.connect(1, 'tab')).toEqual({
        code: 'ABCD-EFGH',
        address: 'https://github.com/login/device',
        interval: 5,
        expiresAt: now + 900000,
      });
      await expect(publishing.poll(1, 'other')).rejects.toThrow();
      expect(await publishing.poll(1, 'tab')).toMatchObject({ waiting: true });
      expect(polls).toBe(0);
      for (const interval of [5, 10]) {
        now += 5000;
        expect(await publishing.poll(1, 'tab')).toMatchObject({ waiting: true, interval });
      }
      now += 10000;
      expect(await publishing.poll(1, 'tab')).toEqual({ available: true, login: 'anna', problem: null, waiting: false, interval: 0 });
      const file = path.join(dataDir, 'state/themes/github.json');
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      const saved = await fs.readFile(file, 'utf8');
      expect(saved).not.toMatch(/access-3|refresh-3|private-code/);
      expect(JSON.stringify(await exportThemes(store, 1))).not.toContain(saved);
      const send = async (service: ThemePublishingService, notes = 'One') => {
        const wish = { version: 'installed', notes } as const;
        const { digest } = await service.prepare('hills', wish, 'olivia', 1);
        return service.publish('hills', wish, { digest }, 'olivia', 1);
      };
      const first = await send(publishing);
      expect(first.problem).toContain('GitHub');
      expect(first.sent).toBe(false);
      expect(first.submission).toBeUndefined();
      expect(JSON.stringify(first)).not.toContain('access-3');
      expect(issues).toHaveLength(1);
      const again = make().publishing;
      expect((await send(again)).problem).toContain('not confirmed');
      lost = false;
      const url = `https://github.com/${repository}/issues/1`;
      expect((await send(again)).issue).toEqual({ url, status: 'waiting' });
      expect(issues).toHaveLength(1);
      expect(gists.size).toBe(1);
      const issue = issues[0];
      if (!issue) throw new Error('Missing issue');
      const initial = issue.body;
      issue.labels.push({ name: 'needs-changes' });
      const count = calls.mock.calls.length;
      now += 3600000;
      await again.connection(1);
      await again.list();
      expect(calls).toHaveBeenCalledTimes(count);
      expect((await again.list(1)).sent).toMatchObject([{ issue: { url, status: 'needs-changes' } }]);
      expect(auth.at(-1)).toContain('"refresh_token":"refresh-3"');
      expect(auth.join()).not.toContain('client_secret');
      expect((await send(again, 'Two')).issue?.url).toBe(url);
      expect(issue.body).not.toBe(initial);
      expect(issues).toHaveLength(1);
      await store.install(theme('1.1.0'), 'file', await replacing(store));
      expect((await send(again, 'Corrected')).issue?.url).toBe(url);
      expect(issues).toHaveLength(1);
      const zip = await download(issue.body, user);
      expect(unpackSubmission(zip).read.statement).toMatchObject({ version: '1.1.0', notes: 'Corrected' });
      await inspect(shop, zip, shop, storeKey);
      expect((await again.list(1)).sent).toEqual([]);
      expect(gists.size).toBe(0);
      expect((await again.withdraw('hills', 'Done', undefined, 1)).issue?.url).toBe(`${url.slice(0, -1)}2`);
      await inspect(shop, await download(issues[1]?.body ?? '', user), shop, storeKey);
      expect((await again.list(1)).sent).toEqual([]);
      expect(gists.size).toBe(0);
      await store.install(theme('2.0.0'), 'file', await replacing(store));
      polls++;
      const revoked = await send(again);
      expect(revoked.problem).toContain('Connect again');
      expect(revoked.submission).toBeDefined();
      expect((await again.connection(1)).login).toBeNull();
      await again.connect(1, 'tab');
      now += 5000;
      await again.poll(1, 'tab');
      const prepared = await again.prepare('hills', { version: 'installed' }, 'olivia', 1);
      now += 18000000;
      const prior = calls.mock.calls.length;
      expect((await again.connection(1)).problem).toContain('Connect again');
      expect((await send(again)).submission).toBeDefined();
      expect((await again.disconnect()).revoke).toContain('github.com/settings');
      await expect(again.publish('hills', { version: 'installed' }, { digest: prepared.digest }, 'olivia', 1)).rejects.toThrow('changed meanwhile');
      expect(calls).toHaveBeenCalledTimes(prior);
      await expect(fs.stat(file)).rejects.toThrow('ENOENT');
    } finally {
      calls.mockRestore();
      clock.mockRestore();
    }
  });

  it('requires the pinned gist owner, exact parts, digest and bounded GitHub responses', async () => {
    const owner = { id: 2, login: 'anne' };
    const id = 'a'.repeat(32);
    const sha = 'b'.repeat(40);
    const bytes = Buffer.alloc(gistPart + 1, 17);
    const issue = gistBody(owner.login, id, sha, sha256Hex(bytes), 2);
    const calls = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.redirect !== 'error') throw new Error('Redirects allowed');
      if (String(url) === `https://api.github.com/gists/${id}/${sha}`)
        return Response.json({
          id,
          owner,
          files: Object.fromEntries(
            [0, 1].map((i) => [
              gistName(i),
              {
                truncated: true,
                raw_url: `https://gist.githubusercontent.com/anne/${id}/raw/${sha}/${gistName(i)}`,
              },
            ]),
          ),
        });
      for (const i of [0, 1])
        if (String(url) === `https://gist.githubusercontent.com/anne/${id}/raw/${sha}/${gistName(i)}`)
          return new Response(bytes.toString('base64', i * gistPart, (i + 1) * gistPart));
      throw new Error('Unexpected address');
    });
    try {
      for (const wrong of [issue.replace('gist.github.com', 'example.org'), issue.replace(sha, 'main'), issue.replace('anne', 'bob'), issue + issue])
        await expect(download(wrong, owner)).rejects.toThrow();
      expect(calls).not.toHaveBeenCalled();
      await expect(download(issue, { ...owner, id: 1 })).rejects.toThrow('belong');
      calls.mockResolvedValueOnce(Response.json({ id, owner, files: { [gistName(0)]: { raw_url: 'https://example.org' } } }));
      await expect(download(issue, owner)).rejects.toThrow('address');
      calls.mockResolvedValueOnce(Response.redirect('https://example.org'));
      await expect(download(issue, owner)).rejects.toThrow();
      calls.mockResolvedValueOnce(Response.json({ id, owner, files: { [gistName(0)]: { size: 1e9 } } }));
      await expect(download(issue, owner)).rejects.toThrow('25 MB');
      await expect(download(issue.replace(sha256Hex(bytes), '0'.repeat(64)), owner)).rejects.toThrow('digest');
      expect((await download(issue, owner)).equals(bytes)).toBe(true);
    } finally {
      calls.mockRestore();
    }
  });

  it('runs the workflow and owner commands offline against a fake issue and local git checkout', async () => {
    const file = parcel('1.0.0', signer, 'hills', 'Hills @bot <script> [x](https://evil.test)');
    const issue = { number: 7, body, state: 'open', labels: [{ name: 'ready' }, { name: 'accepted' }] };
    const event = path.join(root, 'event.json');
    const result = path.join(root, 'result.json');
    const mock = path.join(root, 'mock.ts');
    await fs.writeFile(event, JSON.stringify({ issue }));
    await fs.writeFile(path.join(root, 'file.zip'), file);
    await fs.writeFile(
      mock,
      `
      import fs from 'node:fs';
      const root=import.meta.dirname;
      globalThis.fetch=async(url,init={})=>{
        if(String(url).startsWith('https://github.com/user-attachments/')) return new Response(fs.readFileSync(root+'/file.zip'));
        const json=(file)=>JSON.parse(fs.readFileSync(root+'/'+file+'.json','utf8'));
        if(init.method!=='GET'){
          fs.appendFileSync(root+'/calls',init.method+' '+url+' '+(init.body??'')+'\\n');
          if(String(url).includes('comments')) fs.writeFileSync(root+'/comment.json',init.body);
          return Response.json({});
        }
        if(String(url).includes('comments')) return Response.json(fs.existsSync(root+'/comment.json')?[{...json('comment'),id:42,user:{login:'github-actions[bot]'}}]:[]);
        return Response.json(json('event').issue);
      };
    `,
    );
    const cli = async (command: string, ...args: string[]) =>
      (
        await promisify(execFile)('bun', ['--preload', mock, 'scripts/theme-store.ts', command, shop, ...args], {
          cwd: path.resolve(import.meta.dirname, '../../../..'),
          env: {
            ...process.env,
            GITHUB_REPOSITORY: repository,
            THEME_STORE_KEY: storeKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
            TMPDIR: root,
          },
        })
      ).stdout;
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: shop });
    await buildStore(shop, storeKey, '2026-12-25', []);
    await git('init', '-q');
    await git('config', 'user.name', 'test');
    await git('config', 'user.email', 'test@example.org');
    await git('remote', 'add', 'origin', `https://github.com/${repository}.git`);
    await git('add', '.');
    await git('commit', '-qm', 'Initial');
    const check = async () => {
      await cli('check-issue', event, result);
      await cli('report-issue', event, result);
    };
    await check();
    const report = await fs.readFile(result, 'utf8');
    expect(report).toContain('Ready for review');
    expect(report).not.toMatch(/@|<script>|https:|\[x\]/);
    expect(await cli('review-issue', '7')).toContain(sha256Hex(file));
    await expect(cli('accept-issue', '7', '0'.repeat(64))).rejects.toThrow('ZIP changed');
    expect(await cli('accept-issue', '7', sha256Hex(file))).toContain('Committed locally');
    expect((await readList()).issue).toBe(1);
    await expect(cli('accept-issue', '7', sha256Hex(file))).rejects.toThrow('higher version');
    expect((await readList()).issue).toBe(1);
    await fs.writeFile(event, JSON.stringify({ issue: { ...issue, body: body + body } }));
    await check();
    const calls = await fs.readFile(path.join(root, 'calls'), 'utf8');
    expect(calls).toContain('DELETE https://api.github.com/repos/twentylines/orbis-themes/issues/7/labels/accepted');
    expect(calls).toContain('PATCH https://api.github.com/repos/twentylines/orbis-themes/issues/comments/42');
    expect(calls).toContain('needs-changes');
  }, 60000);
});
