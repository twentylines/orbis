import { UserRepository } from '../../user/user.repository';
import { ThemeCatalogueService } from '../theme-catalogue.service';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MainExceptionFilter } from '@/common/error/exception.filter';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { themeTopics } from '@runtipi/common/schemas/theme/guide';
import { starterTheme } from '@runtipi/common/schemas/theme/starter';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthModule } from '@/modules/auth/auth.module';
import { AuthService } from '@/modules/auth/auth.service';
import { readPackage } from '../theme-files';
import { ThemeDraftsService } from '../theme-drafts.service';
import { ThemeStoreService } from '../theme-store.service';
import { ThemesModule } from '../themes.module';
import { mp3, wav } from './sound.fixture';
import { asZip, folder, orbisPackage } from './theme-package.fixture';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

const people = {
  operator: { user: { id: 1, username: 'olivia', operator: true }, authMethod: 'session', dashboardSessionId: 'one' },
  other: { user: { id: 4, username: 'other', operator: true }, authMethod: 'session', dashboardSessionId: 'four' },
  member: { user: { id: 2, username: 'mallory', operator: false }, authMethod: 'session', dashboardSessionId: 'two' },
  agent: { user: { id: 1, username: 'olivia', operator: true }, authMethod: 'session', agent: { name: 'Claude', rights: [] } },
  full: {
    user: { id: 1, username: 'olivia', operator: true },
    authMethod: 'session',
    agent: { name: 'Full', rights: [], fullControl: async () => true },
  },
  panel: {
    user: { id: 1, username: 'olivia', operator: true },
    authMethod: 'session',
    agent: { name: 'Assistant', rights: [], conversationActive: () => false },
  },
  publisher: { user: { id: 1, username: 'olivia', operator: true }, authMethod: 'session', agent: { name: 'Claude', rights: ['publish-themes'] } },
  proxied: { user: { id: 1, username: 'olivia', operator: true }, authMethod: 'forward-auth' },
};
type Person = keyof typeof people;
class SignedIn {}
const auth = { operatorActionContext: async () => ({ userId: 1 }) };
let dataDir: string;
let app: NestExpressApplication;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-themes-'));
  await fs.mkdir(path.join(dataDir, 'state'));
  const logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const module = await Test.createTestingModule({ imports: [ThrottlerModule.forRoot([{ ttl: 1, limit: 1000 }]), ThemesModule] })
    .overrideProvider(UserRepository)
    .useValue({ getFirstOperator: async () => people.operator.user })
    .overrideModule(AuthModule)
    .useModule({ module: SignedIn, providers: [{ provide: AuthService, useValue: auth }], exports: [AuthService] })
    .useMocker((token) =>
      token === ConfigurationService
        ? { get: (key: string) => (key === 'jwtSecret' ? 'secret' : { dataDir }) }
        : token === LoggerService
          ? logger
          : undefined,
    )
    .compile();
  app = module.createNestApplication<NestExpressApplication>();
  app.useGlobalFilters(new MainExceptionFilter(app.get(LoggerService)));
  app.setGlobalPrefix('/api');
  app.use(cookieParser());
  app.use((request: Request, _response: Response, next: NextFunction) => {
    Object.assign(request, people[request.headers['x-person'] as Person]);
    next();
  });
  await app.listen(0, '127.0.0.1');
});
afterEach(async () => {
  await app.close();
  await fs.rm(dataDir, { recursive: true, force: true });
});

const call = (method: 'get' | 'post' | 'put' | 'delete', url: string, person?: Person) => {
  const request = supertest(app.getHttpServer())[method](url).set('Host', 'orbis.test').set('Origin', 'http://orbis.test');
  return person ? request.set('x-person', person) : request;
};
const send = (url: string, person: Person, files: Map<string, Uint8Array>) => {
  const request = call('post', url, person);
  for (const [name, data] of files) request.attach(name, Buffer.from(data), 'blob');
  return request;
};
const install = (id: string, version?: string) =>
  call('post', '/api/themes', 'operator').attach('package', orbisPackage(id, version), `${id}.orbis`).expect(201);

describe('installing', () => {
  it('requires the offered version and package hash', async () => {
    for (const body of [{}, { version: '1.0.0' }, { sha256: 'a'.repeat(64) }])
      await call('post', '/api/themes/catalogue/hills', 'operator').send(body).expect(400);
  });

  it('takes a package, a zip and a folder', async () => {
    await install('hills');
    await call('post', '/api/themes', 'operator')
      .attach('package', asZip(folder('lake')), 'lake.zip')
      .expect(201);
    const sent = new Map([...folder('sea')].map(([name, data]) => [`sea/${name}`, data]));
    const { body } = await send('/api/themes', 'operator', sent).expect(201);
    expect(body).toEqual({
      theme: { id: 'sea', name: 'Theme sea', version: '1.0.0', digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      messages: [],
    });
    const list = await call('get', '/api/themes', 'member').expect(200);
    expect(list.body.manage).toBe(false);
    expect(list.body.themes.map((theme: { id: string }) => theme.id)).toEqual(['hills', 'lake', 'sea']);
    expect(list.body.themes[0]).toMatchObject({ source: 'file', withdrawn: null, problem: null, update: null, bytes: expect.any(Number) });
  });

  it('takes the starter, and its downloaded folder again after a change', async () => {
    const { body } = await call('post', '/api/themes', 'operator')
      .send({ files: starterTheme('green-hills', 'Green hills') })
      .expect(201);
    expect(body.messages).toEqual([]);
    const pack = await call('get', '/api/themes/packages/green-hills', 'operator').expect(200);
    const files = await readPackage(pack.body);
    files.set('files.json', Buffer.from('{}'));
    files.set('theme.css', Buffer.from('[part="button"] { font-weight: 700 }'));
    const refused = await send('/api/themes', 'operator', files).expect(409);
    expect(refused.body.installed).toMatchObject({ id: 'green-hills', source: 'file', digest: body.theme.digest });
    const next = await send(`/api/themes?replace=${body.theme.digest}`, 'operator', files).expect(201);
    expect(next.body.theme.digest).not.toBe(body.theme.digest);
    await send(`/api/themes?replace=${body.theme.digest}`, 'operator', files).expect(409);
  });

  it('says in one sentence and in a list why a theme is refused, and installs nothing of it', async () => {
    const files = folder('hills', '1.0.0', { 'theme.css': '[part="windw"] { color: red }' });
    const { body } = await send('/api/themes', 'operator', files).expect(422);
    expect(body.message).toBe('There is no part called "windw". Did you mean "window"?');
    expect(body.messages).toContainEqual(expect.objectContaining({ level: 'error', file: 'theme.css', line: 1 }));
    const page = await call('post', '/api/themes', 'operator').attach('package', Buffer.from('<html>'), 'x.orbis').expect(422);
    expect(page.body.message).toBe('This is not a theme package. Choose an .orbis file, a .zip file or the folder itself.');
    await call('post', '/api/themes', 'operator').send({}).expect(400);
    expect((await call('get', '/api/themes', 'operator')).body.themes).toEqual([]);
  });

  it('counts all files of one request together', async () => {
    const large = Buffer.alloc(9 * 1024 * 1024);
    const files = new Map([1, 2, 3, 4].map((at) => [`assets/${at}.png`, large]));
    const { body } = await send('/api/themes/check', 'operator', files).expect(413);
    expect(body.message).toContain('The folder is larger than 32 MB.');
  });

  it('is only for an operator at the dashboard', async () => {
    for (const person of ['member', 'agent', 'proxied', undefined] as const) {
      const denied = person === 'member' || person === 'agent' ? 403 : 401;
      await call('post', '/api/themes', person).send({ files: {} }).expect(denied);
      await call('delete', '/api/themes/hills', person).expect(denied);
      await call('put', '/api/themes/hills/withdrawn', person).send({ reason: 'x' }).expect(denied);
      await call('post', '/api/themes/catalogue/hills', person).expect(denied);
    }
    await call('post', '/api/themes', 'operator').set('Origin', 'https://evil.test').send({ files: {} }).expect(403);
  });
});

describe('checking', () => {
  it('tells an author what is wrong without installing anything', async () => {
    const files = folder('hills', '1.0.0', { 'theme.css': '.btn { color: red }', 'assets/unused.png': folder().get('assets/hills.png') ?? '' });
    const { body } = await send('/api/themes/check', 'agent', files).expect(200);
    expect(body).toMatchObject({ ok: false, kind: 'theme', manifest: { id: 'hills' } });
    expect(body.text.split('\n')[0]).toBe('Orbis cannot install this yet: 1 problem to fix. 2 hints.');
    expect(body.text.split('\n')[1]).toContain('theme.css:1:2 error: No template in this folder uses class="btn".');
    const text = Object.fromEntries([...folder()].flatMap(([name, data]) => (name.endsWith('.png') ? [] : [[name, Buffer.from(data).toString()]])));
    const json = await call('post', '/api/themes/check', 'agent')
      .send({ files: { ...text, 'theme.css': '' } })
      .expect(200);
    expect(json.body).toMatchObject({ ok: true, messages: [], text: 'This theme can be installed.' });
    const damaged = await call('post', '/api/themes/check', 'operator').attach('package', orbisPackage().subarray(0, 200), 'x.orbis').expect(200);
    expect(damaged.body).toMatchObject({ ok: false, manifest: null, messages: [{ message: 'This package is damaged.' }] });
    await call('post', '/api/themes/check', 'member').send({ files: {} }).expect(403);
    expect((await call('get', '/api/themes', 'operator')).body.themes).toEqual([]);
  });
});

it('installs sent text that still has the list of an older package', async () => {
  const text = (version: string) => ({
    'theme.json': Buffer.from(folder('hills', version).get('theme.json') ?? '').toString(),
    'theme.css': '',
    'files.json': '{"version":1,"files":{}}',
  });
  await call('post', '/api/themes', 'operator')
    .send({ files: text('1.0.0') })
    .expect(201);
  await call('put', '/api/themes/mine', 'operator').send({ theme: 'hills' }).expect(200);
  await call('post', '/api/themes', 'operator')
    .query({ replace: (await call('get', '/api/themes', 'operator')).body.themes[0].digest })
    .send({ files: text('1.1.0') })
    .expect(201);
  const { body } = await call('get', '/api/themes/mine', 'operator').expect(200);
  expect(body).toMatchObject({ look: { version: '1.1.0' } });
  await call('get', body.look.url, 'operator').expect(200);
});

it('says that the themes cannot be read, and lets an operator repair them', async () => {
  await install('hills');
  await fs.rm(path.join(dataDir, 'state/themes/withdrawals.json'));
  expect((await call('get', '/api/themes', 'member')).body).toMatchObject({ themes: [], problem: expect.stringContaining('cannot read') });
  await call('delete', '/api/themes/hills', 'operator').expect(503);
  for (const person of ['member', 'agent'] as const) await call('post', '/api/themes/repair', person).expect(403);
  const { body } = await call('post', '/api/themes/repair', 'operator').expect(200);
  expect(body.themes).toMatchObject([{ id: 'hills', withdrawn: expect.stringContaining('Allow this theme again') }]);
  expect((await call('get', '/api/themes', 'member')).body.problem).toBeNull();
});

const cookieOf = ({ headers }: { headers: Record<string, unknown> }) => String([headers['set-cookie']].flat()[0]).split(';')[0] ?? '';
const nothing = { theme: null, mode: null, scheme: null, look: null };
const signInLook = (cookie: string) => call('get', '/api/themes/sign-in').set('Cookie', cookie).expect(200);

describe('without signing in', () => {
  it('shows the theme of the account that used this browser last and nothing else', async () => {
    await install('hills');
    await install('lake');
    const chosen = await call('put', '/api/themes/mine', 'member').send({ theme: 'lake', mode: 'dark' }).expect(200);
    await call('put', '/api/themes/mine', 'operator').send({ theme: 'hills', mode: 'light' }).expect(200);
    expect((await call('get', '/api/themes/sign-in').expect(200)).body).toEqual(nothing);
    expect(chosen.headers['set-cookie']).toEqual([
      expect.stringMatching(/^orbis-look=2\.[\w-]{43}; .*Path=\/api\/themes; .*HttpOnly; SameSite=Strict$/),
    ]);

    const cookie = cookieOf(await call('get', '/api/themes/mine', 'member').expect(200));
    const signIn = await signInLook(cookie);
    expect(signIn.body).toMatchObject({ theme: 'lake', mode: 'dark', look: { id: 'lake' } });
    expect(signIn.text).not.toMatch(/hills|light|mallory|olivia/);
    const look = await call('get', signIn.body.look.url).set('Cookie', cookie).expect(200);
    const picture = look.body.assets['assets/hills.png'];
    await call('get', picture).set('Cookie', cookie).expect(200);

    const other = await call('get', '/api/themes/mine', 'operator').expect(200);
    const hidden = await call('get', other.body.look.url).set('Cookie', cookie).expect(401);
    const absent = await call('get', `/api/themes/files/${'0'.repeat(64)}/theme.json`).expect(401);
    expect(hidden.body).toEqual(absent.body);
    expect(hidden.headers['cache-control']).toBe('no-store');
    await call('get', signIn.body.look.url).expect(401);
    await call('get', signIn.body.look.url, 'proxied').expect(401);
    for (const url of ['/api/themes', '/api/themes/mine', '/api/themes/catalogue']) await call('get', url).set('Cookie', cookie).expect(401);
    await call('put', '/api/themes/mine').set('Cookie', cookie).send({ theme: null }).expect(401);

    await call('put', '/api/themes/mine', 'member').send({ theme: null }).expect(200);
    expect((await signInLook(cookie)).body).toEqual(nothing);
    await call('get', picture).set('Cookie', cookie).expect(401);
  });

  it('shows the theme of the owner in a browser nobody signed in with, when it comes from the store', async () => {
    const origin = { store: `${'A'.repeat(43)}=`, publisher: null };
    await app.get(ThemeStoreService).install(folder('hills'), 'catalogue', { expected: { id: 'hills', version: '1.0.0', origin } });
    await install('lake');
    await call('put', '/api/themes/mine', 'member').send({ theme: 'hills' }).expect(200);
    expect((await call('get', '/api/themes/sign-in')).body).toEqual(nothing);
    await call('put', '/api/themes/mine', 'operator').send({ theme: 'lake', mode: 'dark' }).expect(200);
    expect((await call('get', '/api/themes/sign-in')).body).toEqual(nothing);

    const { body } = await call('put', '/api/themes/mine', 'operator').send({ theme: 'hills', mode: 'dark' }).expect(200);
    const seen = await call('get', '/api/themes/sign-in').expect(200);
    expect(seen.body).toEqual({ theme: 'hills', mode: null, scheme: null, look: body.look });
    expect(seen.headers['set-cookie']).toBeUndefined();
    expect((await call('get', body.look.url).expect(200)).headers['content-encoding']).toBe('gzip');
    expect((await call('get', body.look.url).set('Accept-Encoding', 'identity').expect(200)).headers['content-encoding']).toBeUndefined();
    const lake = (await call('put', '/api/themes/mine', 'member').send({ theme: 'lake' }).expect(200)).body.look.url;
    await call('get', lake).expect(401);
  });

  it('believes no cookie that this server did not make', async () => {
    await install('hills');
    const cookie = cookieOf(await call('put', '/api/themes/mine', 'operator').send({ theme: 'hills' }).expect(200));
    for (const other of [cookie.replace('=1.', '=2.'), cookie.slice(0, -1), 'orbis-look=1', 'orbis-look=', `${cookie}.`, 'orbis-look=j%3A%7B%7D'])
      expect((await signInLook(other)).body).toEqual(nothing);
  });

  it('is not remembered for an AI app or a proxy', async () => {
    for (const person of ['agent', 'full', 'proxied'] as const)
      expect((await call('get', '/api/themes/mine', person)).headers['set-cookie']).toBeUndefined();
  });

  it('ignores the look that older versions had for everybody, and keeps it for them', async () => {
    await install('hills');
    const file = path.join(dataDir, 'state/themes/sign-in.json');
    await fs.writeFile(file, '{"theme":"hills","mode":null,"scheme":null}\n', { mode: 0o600 });
    expect((await call('get', '/api/themes/sign-in')).body).toEqual(nothing);
    await call('put', '/api/themes/sign-in', 'operator').send({ theme: 'hills' }).expect(404);
    expect(await fs.readFile(file, 'utf8')).toContain('hills');
  });

  it('does not say why a withdrawn theme is gone', async () => {
    await install('hills');
    const cookie = cookieOf(await call('put', '/api/themes/mine', 'operator').send({ theme: 'hills' }).expect(200));
    await call('put', '/api/themes/hills/withdrawn', 'operator').send({ reason: 'Between us' }).expect(200);
    expect((await signInLook(cookie)).body).toEqual(nothing);
    await call('delete', '/api/themes/hills', 'operator').expect(200);
  });
});

describe('files', () => {
  it('are fixed to their contents and never act as a page', async () => {
    await install('hills');
    const { body } = await call('put', '/api/themes/mine', 'operator').send({ theme: 'hills' }).expect(200);
    const look = await call('get', body.look.url, 'operator').expect(200);
    const picture = await call('get', look.body.assets['assets/hills.png'], 'operator').expect(200);
    expect(look.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(picture.headers['content-type']).toBe('image/png');
    expect(picture.body).toEqual(folder().get('assets/hills.png'));
    for (const { headers } of [look, picture])
      expect(headers).toMatchObject({
        'cache-control': 'private, max-age=31536000, immutable',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
        'content-disposition': 'attachment',
        'cross-origin-resource-policy': 'same-origin',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
      });
    const digest = body.look.url.split('/')[4];
    for (const name of ['theme.json', 'theme.css', '..%2f..%2finstalled.json', 'assets/..%2f..%2finstalled.json', 'assets/%00', 'look.0.json'])
      expect([400, 404]).toContain((await call('get', `/api/themes/files/${digest}/${name}`, 'operator')).status);
  });

  it('get a new address when the theme changes', async () => {
    await install('hills');
    const before = await call('put', '/api/themes/mine', 'operator').send({ theme: 'hills' }).expect(200);
    const replacement = () => call('post', '/api/themes', 'operator').attach('package', orbisPackage('hills', '1.0.1'), 'hills.orbis');
    const conflict = await replacement().expect(409);
    await replacement().query({ replace: conflict.body.installed.digest }).expect(201);
    const after = await call('get', '/api/themes/mine', 'operator').expect(200);
    expect(after.body.look.url).not.toBe(before.body.look.url);
    await call('get', before.body.look.url, 'operator').expect(404);
  });
});

describe('own sounds', () => {
  const put = (person: Person | undefined, event: string, file: Buffer, name = 'Glöckchen.mp3') =>
    call('put', `/api/themes/sounds/${event}`, person).attach('sound', file, name);

  it('belong to one account, and only that account gets them', async () => {
    const { body } = await put('member', 'window.open', mp3(1)).expect(200);
    expect(body.sound).toEqual({ name: 'Glöckchen.mp3', type: 'audio/mpeg', seconds: 0.99, bytes: mp3(1).length, url: expect.any(String) });
    expect((await call('get', '/api/themes/sounds', 'member')).body).toEqual({ sounds: { 'window.open': body.sound } });
    expect((await call('get', '/api/themes/sounds', 'operator')).body).toEqual({ sounds: {} });

    const file = await call('get', body.sound.url, 'member').expect(200);
    expect(file.body).toEqual(mp3(1));
    expect(file.headers).toMatchObject({
      'content-type': 'audio/mpeg',
      'content-disposition': 'attachment',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
      'cache-control': 'private, no-cache',
    });
    await call('get', body.sound.url, 'operator').expect(404);
    for (const person of [undefined, 'proxied'] as const) {
      await call('get', body.sound.url, person).expect(401);
      await call('get', '/api/themes/sounds', person).expect(401);
      await put(person, 'window.open', mp3(1)).expect(401);
    }
  });

  it('are refused in words, and the old one stays', async () => {
    await put('member', 'window.open', wav(1), 'first.wav').expect(200);
    const long = await put('member', 'window.open', wav(12)).expect(422);
    expect(long.body.message).toBe('This sound is 12 seconds long. Use one of at most 10 seconds.');
    expect((await put('member', 'window.open', Buffer.from('<html>'), 'a.mp3').expect(422)).body.message).toBe('This is not a WAV, MP3 or OGG file.');
    const large = await put('member', 'window.open', Buffer.alloc(5 * 1024 * 1024 + 1)).expect(413);
    expect(large.body.message).toContain('larger than 5 MB');
    await call('put', '/api/themes/sounds/window.open', 'member').expect(400);
    for (const event of ['window.shake', 'constructor', '..%2f..%2fmine']) await put('member', event, mp3(1)).expect(404);
    expect((await call('get', '/api/themes/sounds', 'member')).body.sounds['window.open'].name).toBe('first.wav');
  });

  it('go when they are replaced or taken away, and a damaged list is an empty one', async () => {
    const files = path.join(dataDir, 'state/themes/sounds/2');
    await put('member', 'window.open', mp3(1)).expect(200);
    await put('member', 'window.close', mp3(1)).expect(200);
    await put('member', 'window.open', wav(1)).expect(200);
    expect(await fs.readdir(files)).toHaveLength(3);
    await call('delete', '/api/themes/sounds/window.close', 'member').expect(200);
    await call('delete', '/api/themes/sounds/window.close', 'member').expect(200);
    expect(await fs.readdir(files)).toHaveLength(2);
    await fs.writeFile(path.join(files, 'list.json'), '{"version":1,"sounds":{"window.open":{"digest":"../../mine"}}}');
    expect((await call('get', '/api/themes/sounds', 'member').expect(200)).body).toEqual({ sounds: {} });
    await call('get', '/api/themes/sounds/files/list.json', 'member').expect(404);
  });
});

describe('drafts', () => {
  const texts = (id = 'hills', version = '1.0.0', more: Record<string, string> = {}) => ({
    'theme.json': folder(id, version).get('theme.json')?.toString() ?? '',
    'theme.css': folder(id, version).get('theme.css')?.toString() ?? '',
    ...more,
  });
  const save = (person: Person, files: Record<string, string>, replaces?: string) =>
    call('post', '/api/themes/drafts', person).send({ files, ...(replaces ? { replaces } : {}) });

  it('sweeps only the unfinished panel package on restart', async () => {
    await install('hills');
    const clone = (person: Person, name: string) => call('post', '/api/themes/drafts/clone', person).send({ from: 'hills', name }).expect(200);
    const { body: unfinished } = await clone('panel', 'Unfinished');
    const { body: saved } = await clone('agent', 'Saved');
    const packs = () => fs.readdir(path.join(dataDir, 'state/themes/drafts'));
    expect(await packs()).toContain(`${unfinished.digest}.orbis`);
    const restarted = new ThemeDraftsService(app.get(ConfigurationService), app.get(ThemeStoreService), app.get(LoggerService));
    try {
      await restarted.onApplicationBootstrap();
      expect(await packs()).toEqual(expect.arrayContaining(['list.json', `${saved.digest}.orbis`]));
      expect(await packs()).not.toContain(`${unfinished.digest}.orbis`);
      expect(await restarted.list()).toMatchObject([{ name: 'Saved' }]);
    } finally {
      restarted.onModuleDestroy();
    }
  });

  it('allows Full Control to install exactly the reviewed local draft and choose it', async () => {
    const {
      body: { digest },
    } = await save('full', texts('hills', '1.0.0', { 'theme.css': '' })).expect(200);
    await call('post', '/api/themes/drafts/hills/approve', 'full')
      .send({ digest: '0'.repeat(64) })
      .expect(409);
    await call('post', '/api/themes/drafts/hills/approve', 'full').send({ digest }).expect(201);
    await call('put', '/api/themes/mine', 'full').send({ theme: 'hills' }).expect(200);
    await call('post', '/api/themes/repair', 'full').expect(403);
  });

  it('are looked at by operators only, and installed by a person exactly as they were seen', async () => {
    const saved = await send('/api/themes/drafts', 'operator', folder()).expect(200);
    expect(saved.body).toMatchObject({ saved: true, id: 'hills', ok: true, messages: [] });
    expect((await call('get', '/api/themes', 'operator')).body.themes).toEqual([]);

    const { body: review } = await call('get', '/api/themes/drafts/hills', 'operator').expect(200);
    expect(review).toMatchObject({ from: 'person', ok: true, installed: null, look: { id: 'hills', version: '1.0.0' } });
    const look = await call('get', review.look.url, 'operator').expect(200);
    expect(look.body.manifest.id).toBe('hills');
    await call('get', look.body.assets['assets/hills.png'], 'operator').expect(200).expect('Content-Type', 'image/png');
    await call('get', review.look.url, 'member').expect(404);
    await call('get', review.look.url).expect(401);
    for (const url of ['/api/themes/drafts', '/api/themes/drafts/hills', '/api/themes/packages/hills?version=draft'])
      await call('get', url, 'member').expect(403);

    await send('/api/themes/drafts', 'operator', folder('hills', '1.0.1')).expect(200);
    const late = await call('post', '/api/themes/drafts/hills/approve', 'operator').send({ digest: review.digest }).expect(409);
    expect(late.body.message).toContain('changed meanwhile');
    const digest = (await call('get', '/api/themes/drafts/hills', 'operator')).body.digest;
    for (const person of ['agent', 'member'] as const) await call('post', '/api/themes/drafts/hills/approve', person).send({ digest }).expect(403);
    await call('post', '/api/themes/drafts/hills/approve', 'operator').send({ digest }).expect(201);
    expect((await call('get', '/api/themes', 'operator')).body.themes).toMatchObject([{ id: 'hills', version: '1.0.1', source: 'file' }]);
    expect((await call('get', '/api/themes/drafts', 'operator')).body.drafts).toEqual([]);
    await call('get', '/api/themes/drafts/hills', 'operator').expect(404);
  });

  it('requires the reviewed installed copy for a replacement by file or draft', async () => {
    await install('hills');
    await call('put', '/api/themes/mine', 'operator').send({ theme: 'hills' }).expect(200);
    await send('/api/themes/drafts', 'operator', folder('hills', '1.1.0')).expect(200);
    const review = async () => (await call('get', '/api/themes/drafts/hills', 'operator')).body;
    const { digest, installed } = await review();
    const approve = (replace?: string) => call('post', '/api/themes/drafts/hills/approve', 'operator').send({ digest, replace });
    await approve().expect(409);
    const file = () => send('/api/themes', 'operator', folder('hills', '2.0.0')).query({ replace: installed.digest });
    await file().expect(201);
    await file().expect(409);
    await approve(installed.digest).expect(409);
    expect((await call('get', '/api/themes/mine', 'operator')).body.look.version).toBe('2.0.0');
    await approve((await review()).installed.digest).expect(201);
  });

  it('can be written by an AI as text, which keeps the pictures and never writes over what a person did', async () => {
    await install('hills');
    const { body: first } = await save('agent', texts('hills', '1.1.0')).expect(200);
    expect(first).toMatchObject({ saved: true, ok: true });
    const read = await call('get', '/api/themes/packages/hills/files?version=draft', 'agent').expect(200);
    expect(read.body).toMatchObject({ version: '1.1.0', digest: first.digest, others: [{ name: 'assets/hills.png', bytes: 33 }] });
    expect(Object.keys(read.body.files)).toEqual(['theme.css', 'theme.json']);

    await send('/api/themes/drafts', 'operator', folder('hills', '1.2.0')).expect(200);
    const refused = await save('agent', texts('hills', '1.3.0')).expect(409);
    expect(refused.body.message).toContain('A person is working on a draft of "hills"');
    await call('delete', '/api/themes/drafts/hills', 'agent').expect(403);
    const { digest } = (await call('get', '/api/themes/drafts/hills', 'agent').expect(200)).body;
    await save('agent', texts('hills', '1.3.0'), digest).expect(200);
    expect((await call('get', '/api/themes/drafts', 'operator')).body.drafts).toMatchObject([{ id: 'hills', version: '1.3.0', from: 'ai' }]);
    await call('delete', '/api/themes/drafts/hills', 'agent').expect(200);
    await call('delete', '/api/themes/drafts/hills', 'operator').expect(404);
    await call('delete', '/api/themes/drafts', 'agent').expect(403);
  });

  it('keep mistakes that can be corrected, but cannot be installed with them', async () => {
    const { body } = await save('agent', texts('hills', '1.0.0', { 'theme.css': '* { behavior: url(https://example.com/x) }' })).expect(200);
    expect(body).toMatchObject({ saved: true, ok: false });
    expect(body.messages.length).toBeGreaterThan(0);
    const { body: review } = await call('get', '/api/themes/drafts/hills', 'operator').expect(200);
    expect(review).toMatchObject({ ok: false, look: null });
    await call('post', '/api/themes/drafts/hills/approve', 'operator').send({ digest: review.digest }).expect(422);
    expect((await call('get', '/api/themes/drafts', 'operator')).body.drafts).toHaveLength(1);
    expect((await save('agent', { 'theme.json': '{' }).expect(200)).body).toMatchObject({ saved: false });
    const widget = {
      'widget.json': '{ "api": 1, "id": "clock", "name": "Clock", "version": "1.0.0", "sizes": ["small"] }',
      'template.html': '<p>hi</p>',
    };
    expect((await save('agent', widget).expect(200)).body).toMatchObject({ saved: false, messages: [{ message: 'This is a widget.' }] });
    await save('agent', texts(), 'something').expect(400);
  });

  it('come back as the same pack file they went in as, and a damaged list can be cleared', async () => {
    await send('/api/themes/drafts', 'operator', folder()).expect(200);
    const response = await call('get', '/api/themes/packages/hills?version=draft', 'operator').buffer().expect(200);
    expect(response.headers['content-disposition']).toBe('attachment; filename="hills-1.0.0.orbis"');
    expect(response.body.equals(orbisPackage('hills'))).toBe(true);
    await call('get', '/api/themes/packages/hills', 'operator').expect(404);
    await call('get', '/api/themes/packages/hills?version=other', 'operator').expect(400);
    await install('lake');
    expect((await call('get', '/api/themes/packages/lake', 'operator').buffer().expect(200)).body.equals(orbisPackage('lake'))).toBe(true);

    await fs.writeFile(path.join(dataDir, 'state/themes/drafts/list.json'), '{');
    const broken = await call('get', '/api/themes/drafts', 'operator').expect(503);
    expect(broken.body.message).toContain('An operator can delete all drafts');
    await call('delete', '/api/themes/drafts', 'operator').expect(200);
    await send('/api/themes/drafts', 'operator', folder()).expect(200);
    expect((await call('get', '/api/themes', 'operator')).body.themes).toHaveLength(1);
  });

  it('can be changed one file at a time, and say which texts a complete version leaves behind', async () => {
    const page = { 'templates/startup.html': '<scene seconds="1"><p>Hello</p></scene>' };
    await send('/api/themes', 'operator', folder('hills', '1.0.0', page)).expect(201);
    const css = '[part="wallpaper"] { opacity: 0.5 }';
    const onto = { id: 'hills', version: 'installed' };
    const change = { files: { 'theme.css': css }, onto };
    expect((await call('post', '/api/themes/check', 'agent').send(change).expect(200)).body.kind).toBe('theme');
    const { body } = await call('post', '/api/themes/drafts', 'agent').send(change).expect(200);
    expect(body).toMatchObject({ saved: true, id: 'hills' });
    expect(body.gone).toBeUndefined();
    const read = (await call('get', '/api/themes/packages/hills/files?version=draft', 'agent').expect(200)).body;
    expect(read.files).toMatchObject({ ...page, 'theme.css': css });
    expect(read.others).toHaveLength(1);

    expect((await save('agent', texts('hills', '1.0.1')).expect(200)).body.gone).toEqual(['templates/startup.html']);
    await call('post', '/api/themes/drafts', 'agent')
      .send({ ...change, onto: { id: 'lake', version: 'installed' } })
      .expect(404);
    await call('post', '/api/themes/drafts', 'agent')
      .send({ ...change, onto: { id: '../x', version: 'installed' } })
      .expect(400);
  });
});

describe('publishing', () => {
  beforeEach(() => {
    vi.spyOn(app.get(ThemeCatalogueService), 'latest').mockResolvedValue({ version: 1, issue: 0, themes: [], withdrawn: [] });
  });

  it('keeps GitHub access with the owner and makes no requests without a client id', async () => {
    const github = '/api/themes/publishing/github';
    const calls = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
    try {
      for (const who of ['full', 'publisher', 'agent', 'other', 'member'] as const) {
        await call('get', github, who).expect(403);
        await call('post', `${github}/connect`, who).expect(403);
        await call('post', `${github}/poll`, who).expect(403);
        await call('delete', github, who).expect(403);
      }
      await call('get', github, 'operator').expect(200, { available: false, login: null, problem: null });
      await call('post', `${github}/connect`, 'operator').expect(409);
      await call('delete', github, 'operator').expect(200);
      expect(calls).not.toHaveBeenCalled();
    } finally {
      calls.mockRestore();
    }
  });

  it('downloads the signed ZIP only through an operator dashboard session', async () => {
    const files = folder('hills', '1.0.0', {
      'theme.json': JSON.stringify({
        api: 1,
        id: 'hills',
        version: '1.0.0',
        name: 'Hills',
        author: 'Mira',
        licence: 'MIT',
        tokens: { accent: '#245edb' },
      }),
    });
    await send('/api/themes', 'operator', files).expect(201);
    const base = '/api/themes/publishing/hills';
    const {
      body: { digest },
    } = await call('post', `${base}/prepare`, 'operator').expect(200);
    const {
      body: { submission },
    } = await call('post', base, 'operator').send({ digest }).expect(201);
    for (const who of ['full', 'publisher', 'agent', 'member', 'proxied'] as const)
      await call('get', submission.download, who).expect(who === 'proxied' ? 401 : 403);
    await call('get', submission.download, 'operator')
      .expect(200)
      .expect('Cache-Control', 'private, no-store')
      .expect('Content-Type', 'application/zip')
      .expect('Content-Disposition', 'attachment; filename="orbis-theme.zip"');
  });
  it('is never done by an AI app, which may only ask, and only when a person allowed it', async () => {
    await install('hills');
    const digest = 'a'.repeat(64);
    for (const person of ['agent', 'publisher', 'member'] as const) {
      await call('post', '/api/themes/publishing/hills', person).send({ digest }).expect(403);
      await call('post', '/api/themes/publishing/hills/prepare', person).expect(403);
      await call('post', '/api/themes/publishing/hills/withdraw', person).send({ reason: 'x' }).expect(403);
      await call('get', '/api/themes/publishing/hills/request', person).expect(403);
      await call('get', `/api/themes/publishing/files/${digest}`, person).expect(403);
      await call('delete', '/api/themes/publishing/hills/request', person).expect(403);
    }
    for (const person of ['agent', 'member', 'operator'] as const) await call('post', '/api/themes/publishing/hills/request', person).expect(403);
    const refused = await call('post', '/api/themes/publishing/hills/request', 'publisher').expect(409);
    expect(refused.body.message).toContain('Say who made it.');
    expect((await call('get', '/api/themes/publishing', 'agent').expect(200)).body).toMatchObject({ available: true, github: true, waiting: [] });
  });

  it('has a guide with the names and limits this Orbis knows', async () => {
    const { body } = await call('get', '/api/themes/reference', 'agent').expect(200);
    expect(body.reference).toContain('theme.json');
    expect(body.limits).toMatchObject({ files: 256, oneTextFile: '256 KB' });
  });

  it('has a short guide that gives each topic on request, within one answer of a tool', async () => {
    const guide = async (topic = '') => (await call('get', `/api/themes/guide${topic}`, 'agent').expect(200)).body;
    const start = await guide();
    expect(start).toMatchObject({ limits: { files: 256 }, assets: expect.any(String) });
    expect(JSON.stringify(start).length).toBeLessThan(6000);
    for (const topic of Object.keys(themeTopics)) {
      const answer = await guide(`?topic=${topic}`);
      expect(start.text).toContain(`- ${topic}: `);
      expect(JSON.stringify(answer).length).toBeLessThan(30_000);
      expect('publishing' in answer).toBe(topic === 'extras');
    }
    for (const topic of ['nothing', 'toString', '']) await call('get', `/api/themes/guide?topic=${topic}`, 'agent').expect(400);
  });
});
