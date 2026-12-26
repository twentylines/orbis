import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { fromPartial } from '@total-typescript/shoehorn';
import jpeg from 'jpeg-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { approval } from '../../assistant/assistant-approval';
import { automatic } from '../../assistant/assistant-policy';
import { preparePicture, previewPicture, readCommons, releasePicture, searchWallpapers } from '../../desktop-preferences/wallpaper-search';
import { WALLPAPER_LIMIT } from '../../desktop-preferences/desktop-wallpaper-limits';
import { png } from '../../themes/__tests__/theme-package.fixture';
import { readPackage } from '../../themes/theme-files';
import * as addresses from '../../widgets/public-address';
import { AgentApi } from '../agent-api';
import { McpService, type Agent } from '../mcp.service';
import { chooseYourself } from '../look-name';
import { deskWorld } from './desk-world';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');
vi.mock('node:dns/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:dns/promises')>()),
  lookup: async () => [{ address: '127.0.0.1', family: 4 }],
}));

const photo = jpeg.encode({ width: 1920, height: 960, data: Buffer.alloc(1920 * 960 * 4, 98), comments: ['private metadata'] }).data;
const url = 'https://upload.wikimedia.org/wikipedia/commons/sky.jpg';
const credit = { title: 'Dusk', author: 'Ada', licence: 'CC BY 4.0', source: 'https://commons.wikimedia.org/wiki/Special:Redirect/page/42' };
const page = {
  pageid: 42,
  title: 'File:Dusk.jpg',
  imageinfo: [
    {
      width: 3840,
      height: 1920,
      mime: 'image/jpeg',
      thumburl: url,
      extmetadata: { Artist: { value: '<b>Ada</b>' }, LicenseShortName: { value: credit.licence } },
    },
  ],
};
let server: http.Server;
let desk: Awaited<ReturnType<typeof deskWorld>>;
let requests: string[];
let mode: string;
beforeEach(async () => {
  desk = await deskWorld();
  mode = 'photo';
  requests = [];
  server = http.createServer((request, response) => {
    const route = new URL(request.url ?? '', 'https://example.test');
    requests.push(route.pathname);
    if (route.pathname === '/w/api.php') {
      expect(route.searchParams.get('gsrsearch')).toBe('calm sunset filetype:bitmap');
      expect(request.headers.authorization).toBeUndefined();
      expect(request.headers.cookie).toBeUndefined();
      return response.end(JSON.stringify({ query: { pages: mode === 'none' ? [] : [page] } }));
    }
    if (mode === 'timeout') return;
    if (mode === 'redirect') return response.writeHead(302, { location: 'https://127.0.0.1/private' }).end();
    if (mode === 'large') return response.writeHead(200, { 'Content-Length': WALLPAPER_LIMIT + 1 }).end();
    response.setHeader('Content-Type', 'image/jpeg');
    response.end(mode === 'wrong' ? Buffer.from('not an image') : mode === 'broken' ? photo.subarray(0, 500) : photo);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  vi.spyOn(https, 'get').mockImplementation(((destination: URL, options: http.RequestOptions, done: (response: http.IncomingMessage) => void) =>
    http.get({ ...options, hostname: destination.hostname, path: destination.pathname + destination.search, port }, done)) as typeof https.get);
  vi.spyOn(addresses, 'isPublicAddress').mockReturnValue(true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await desk.clean();
});

async function find() {
  const [result] = await searchWallpapers(1, 'calm sunset');
  if (!result) throw new Error('Missing picture');
  expect(result).toMatchObject(credit);
  return result.id;
}

it('rejects private DNS answers before connecting', async () => {
  vi.mocked(addresses.isPublicAddress).mockRestore();
  await expect(readCommons(new URL(url), true)).rejects.toThrow('private address');
  expect(requests).toEqual([]);
});
it.each([
  'https://example.invalid/a',
  'me@example.invalid',
  'http//x',
  'a=b&c=d',
  '192.168.1.20',
  '{{secret:key}}',
  'one\ntwo',
  'a'.repeat(101),
  ' ',
])('sends no search for %j', async (words) => {
  await expect(searchWallpapers(1, words)).rejects.toThrow('public search words');
  expect(requests).toEqual([]);
});
it.each([
  'https://example.invalid/wikipedia/commons/sky.jpg',
  'http://upload.wikimedia.org/wikipedia/commons/sky.jpg',
  'https://upload.wikimedia.org:8443/wikipedia/commons/sky.jpg',
  'https://upload.wikimedia.org.example.invalid/wikipedia/commons/sky.jpg',
  'https://me:pass@upload.wikimedia.org/wikipedia/commons/sky.jpg',
  'https://upload.wikimedia.org/wikipedia/commons/../../other/sky.jpg',
  'https://commons.wikimedia.org/wiki/Main_Page',
])('reads no picture from %s', async (place) => {
  await expect(readCommons(new URL(place), true)).rejects.toThrow('outside Wikimedia Commons');
  expect(requests).toEqual([]);
});
it.each([
  ['redirect', 'private address'],
  ['wrong', 'readable JPEG'],
  ['broken', 'readable JPEG'],
  ['large', 'too large'],
])('rejects %s at planning time', async (bad, reason) => {
  mode = bad;
  const wallpaper = await find();
  await expect(desk.plan('set_wallpaper', { wallpaper })).rejects.toThrow(reason);
  expect(requests).toHaveLength(2);
  expect(desk.writes).toEqual([]);
});
it('stops waiting and reports empty searches and unknown pictures', async () => {
  mode = 'timeout';
  await expect(readCommons(new URL(url), true, 80)).rejects.toThrow('too long');
  mode = 'none';
  await expect(find()).rejects.toThrow('No licensed landscape');
  await expect(desk.plan('set_wallpaper', { wallpaper: url })).rejects.toThrow('must be one of');
  mode = 'photo';
  await expect(preparePicture(2, await find())).rejects.toThrow('no longer available');
});

it('shows and saves exactly one reviewed picture with both palettes and bars, then restores the uploaded image in one undo', async () => {
  const old = await desk.wallpapers.upload(1, png());
  await desk.preferences.write(1, { ...(await desk.preferences.read(1)), wallpaperMode: 'custom', appearance: { wallpaperImage: old.hash } });
  const before = await desk.preferences.read(1);
  const input = {
    wallpaper: await find(),
    colour: '#db5921',
    dark: { raised: '#523829' },
    light: { text: '#ffffff' },
    bars: { top: ['search'], bottom: 'corner', hides: 'automatic' },
    name: 'Evening',
  };
  expect(await desk.use('get_look', { wallpaper: input.wallpaper })).toMatchObject({
    sample: { accent: expect.stringMatching(/^#/), themeColour: expect.stringMatching(/^#/) },
  });
  const plan = await desk.plan('change_colours', input);
  const suggestion = { tool: 'change_colours', input, plan, era: 'test' };
  const card = await approval('one', suggestion, fromPartial({}), desk.api);
  for (const mode of ['auto', 'full', 'unattended'] as const) expect(automatic(mode, card, suggestion, [])).toBe(true);
  expect(automatic('ask', card, suggestion, [])).toBe(false);
  expect(card.approval?.look).toMatchObject({
    photo: credit,
    colours: { after: { name: 'Evening' } },
    bars: { after: { bottom: 'corner' } },
    wallpaper: { before: { image: old.hash } },
  });
  const hash = plan.look?.photo?.image;
  const preview = await desk.wallpapers.read(1, hash);
  expect(preview.data.includes('private metadata')).toBe(false);
  expect(preview.width).toBe(1920);
  expect(desk.writes).toEqual([]);
  const result = await desk.use('change_colours', input);
  expect(result).toMatchObject({ verified: true, changed: true, undo: { tool: 'save_desktop_preferences' } });
  expect(previewPicture(1, String(hash))).toBeUndefined();
  expect((await desk.wallpapers.read(1, hash)).data).toEqual(preview.data);
  expect(requests).toHaveLength(2);
  expect(await desk.undo(result)).toMatchObject({ verified: true, changed: true });
  expect(await desk.preferences.read(1)).toEqual(before);
  expect((await desk.wallpapers.read(1, old.hash)).data).toEqual(png());
});

it('drops a declined preview without ever touching a saved wallpaper', async () => {
  const wallpaper = await find();
  const { look } = await desk.plan('set_wallpaper', { wallpaper });
  const hash = String(look?.photo?.image);
  expect(previewPicture(1, hash)).toBeDefined();
  expect(previewPicture(2, hash)).toBeUndefined();
  releasePicture(1, wallpaper);
  await expect(desk.wallpapers.read(1, hash)).rejects.toThrow('not found');
  await expect(preparePicture(1, wallpaper)).rejects.toThrow('no longer available');
});

it.each(['Orbis XP', 'Orbis 2000'])('puts the photo and colours inside a separate %s pack', async (name) => {
  const original = await desk.installTheme({ name, wallpaper: 'assets/hills.png', licence: 'MIT', author: 'Painter' });
  await desk.use('choose_look', { look: name });
  const wallpaper = await find();
  const input = { wallpaper, name: 'Dusk', colour: '#ac5245' };
  const changed = await desk.use('change_colours', input);
  expect(changed).toMatchObject({ verified: true, changed: true });
  const { themes } = await desk.themes.installed();
  expect(themes.find((t) => t.id === 'orbis-xp')?.digest).toBe(original.theme.digest);
  const copy = themes.find((t) => t.name === 'Dusk');
  if (!copy) throw new Error('No copy');
  const files = await readPackage(await desk.themes.readPackageFile(copy.digest));
  const manifest = JSON.parse(Buffer.from(files.get('theme.json') ?? '').toString());
  expect(manifest).toMatchObject({
    id: 'orbis-xp-copy',
    author: 'Painter',
    licence: 'MIT',
    wallpaper: expect.stringMatching(/^assets\/wallpaper-.*\.jpg$/),
  });
  expect(files.has(manifest.wallpaper)).toBe(true);
  expect(await desk.undo(changed)).toMatchObject({ verified: true, changed: true });
  expect((await desk.themes.current(1)).theme).toBe('orbis-xp');
  releasePicture(1, wallpaper);
});

it('recolours a file clone that wears one of its schemes in a new copy, and takes that back', async () => {
  await desk.installTheme({ schemes: [{ id: 'olive', name: 'Olive', tokens: { accent: '#6b7a2f' } }] });
  const { id, digest } = await desk.use('clone_theme', { from: 'orbis-xp', name: 'Quiet' });
  await desk.drafts.approve(String(id), String(digest));
  await desk.use('choose_look', { look: 'Quiet', scheme: 'Olive' });
  const changed = await desk.use('change_colours', { colour: '#7a1f3d' });
  expect(changed).toMatchObject({ verified: true, changed: true });
  expect((await desk.themes.current(1)).theme).not.toBe(id);
  await desk.undo(changed);
  expect(await desk.themes.current(1)).toMatchObject({ theme: id, scheme: 'olive' });
});

it('gives up looked-at samples before it refuses another picture', async () => {
  for (let count = 0; count < 13; count++) await preparePicture(1, await find(), true);
  const kept = [];
  for (let count = 0; count < 12; count++) {
    const id = await find();
    await preparePicture(1, id);
    kept.push(id);
  }
  await expect(preparePicture(1, await find())).rejects.toThrow('waiting for review');
  for (const id of kept) releasePicture(1, id);
});

it('clones files into a separately reviewed draft and refuses to write over an installed theme', async () => {
  const original = await desk.installTheme({ author: 'Artist', licence: 'MIT' });
  const { id, digest } = await desk.use('clone_theme', { from: 'orbis-xp', name: 'Quiet' });
  const onto = { id: String(id), version: 'draft' as const };
  const { files } = await desk.drafts.completed(new Map([['theme.css', Buffer.from('[part="button"] {background:#004455}')]]), onto, true);
  const saved = await desk.drafts.save(files, 'ai', String(digest), true);
  if (!saved.saved) throw new Error(JSON.stringify(saved.messages));
  expect((await desk.drafts.review(onto.id)).manifest).toMatchObject({ name: 'Quiet', licence: 'MIT', author: { name: 'Artist' } });
  expect((await desk.themes.installed()).themes).toHaveLength(1);
  const altered = new Map(files);
  const manifest = JSON.parse(Buffer.from(files.get('theme.json') ?? '').toString());
  altered.set('theme.json', Buffer.from(JSON.stringify({ ...manifest, author: 'New name' })));
  await expect(desk.drafts.save(altered, 'ai', saved.digest, true)).rejects.toThrow('original author');
  await desk.drafts.approve(onto.id, saved.digest);
  expect((await desk.drafts.texts(onto.id, 'installed')).files['theme.css']).toContain('#004455');
  expect((await desk.drafts.package('orbis-xp', 'installed')).digest).toBe(original.theme.digest);
  await expect(desk.drafts.save(files, 'ai', undefined, true)).rejects.toThrow('separate copy');
});

it('adds rules to a copy and refuses to lose the style of the theme', async () => {
  const css = Array.from({ length: 80 }, (_, row) => `[part="button"] {\n  padding: ${row}px;\n}`).join('\n');
  await desk.installTheme({}, { 'theme.css': Buffer.from(css) });
  const { id } = await desk.use('clone_theme', { from: 'orbis-xp', name: 'Night' });
  const onto = { id: String(id), version: 'draft' as const };
  const round = '[part="button"] { border-radius: 999px; }';
  const sent = new Map([['theme.css', Buffer.from(round)]]);
  const written = async (...given: Parameters<typeof desk.drafts.completed>) =>
    Buffer.from((await desk.drafts.completed(...given)).files.get('theme.css') ?? '').toString();
  await expect(written(sent, onto, true)).rejects.toThrow('as addCss');
  expect(await written(new Map(), onto, true, { addCss: round })).toBe(`${css}\n\n${round}\n`);
  expect(await written(sent, onto, true, { rewrite: true })).toBe(round);
  await expect(written(new Map(), undefined, true, { addCss: round })).rejects.toThrow('needs onto');
});

it('asks for a suggested name only when making a new unnamed look', async () => {
  const mcp = new McpService(fromPartial({}), fromPartial({ getTranslation: async () => ({}) }), fromPartial({ info: vi.fn(), error: vi.fn() }));
  vi.spyOn(AgentApi.prototype, 'get').mockImplementation(desk.api.get);
  const interact = vi.fn(async () => JSON.stringify({ state: 'answered', result: 'Name: Warm leaves' }));
  const suggest = vi.fn(async () => 'Review');
  const agent: Agent = { userId: 1, port: 1, name: 'Assistant', rights: [], access: 'full', person: { interact, suggest, used: vi.fn() } };
  const input = { colour: '#bd6716', suggestion: 'Autumn' };
  await mcp.run('change_colours', input, agent);
  expect(interact).toHaveBeenCalledWith('ask_person', expect.objectContaining({ fields: [expect.objectContaining({ placeholder: 'Autumn' })] }));
  expect(suggest).toHaveBeenCalledWith('change_colours', expect.objectContaining({ name: 'Warm leaves' }), expect.anything(), undefined);
  await mcp.run('change_colours', { ...input, name: 'Fire' }, agent);
  await desk.use('change_colours', { ...input, name: 'Fire' });
  await mcp.run('change_colours', { light: { accent: '#a42211' } }, agent);
  await mcp.run('change_colours', { colour: '#082b4f' }, agent);
  await desk.installTheme();
  await desk.use('choose_look', { look: 'xp' });
  await desk.use('change_colours', { colour: '#082b4f', name: 'Night' });
  await mcp.run('change_colours', { colour: '#cd8a14' }, agent);
  expect(interact).toHaveBeenCalledTimes(1);
  expect(suggest).toHaveBeenCalledTimes(5);
  interact.mockResolvedValueOnce(chooseYourself);
  await mcp.run('change_colours', { colour: '#7a1f3d', suggestion: 'Wine' }, agent);
  expect(suggest).toHaveBeenLastCalledWith('change_colours', expect.objectContaining({ name: 'Wine' }), expect.anything(), undefined);
});

it('matches an existing photo locally without replacing or uploading it', async () => {
  const image = 'a'.repeat(64);
  await desk.preferences.write(1, { ...(await desk.preferences.read(1)), wallpaperMode: 'custom', appearance: { wallpaperImage: image } });
  const result = await desk.use('change_colours', { matchWallpaper: true });
  expect(await desk.preferences.read(1)).toMatchObject({ appearance: { wallpaperImage: image, wallpaperColours: true } });
  await desk.undo(result);
  expect(await desk.preferences.read(1)).toMatchObject({ appearance: { wallpaperImage: image, wallpaperColours: false } });
  expect(requests).toEqual([]);
});

it('expires an unused preview even if nobody opens the conversation again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const id = await find();
    const { image } = await preparePicture(1, id);
    expect(previewPicture(1, image)).toBeDefined();
    vi.advanceTimersByTime(60 * 60_000);
    expect(previewPicture(1, image)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
