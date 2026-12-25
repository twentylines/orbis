import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import type { NextFunction, Request, Response } from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthModule } from '@/modules/auth/auth.module';
import { AuthService } from '@/modules/auth/auth.service';
import { ThemesModule } from '../themes.module';
import { mp3, wav } from './sound.fixture';
import { asZip, folder, orbisPackage } from './theme-package.fixture';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

const people = {
  operator: { user: { id: 1, username: 'olivia', operator: true }, authMethod: 'session', dashboardSessionId: 'one' },
  member: { user: { id: 2, username: 'mallory', operator: false }, authMethod: 'session', dashboardSessionId: 'two' },
  agent: { user: { id: 1, username: 'olivia', operator: true }, authMethod: 'session' },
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
    .overrideModule(AuthModule)
    .useModule({ module: SignedIn, providers: [{ provide: AuthService, useValue: auth }], exports: [AuthService] })
    .useMocker((token) => (token === ConfigurationService ? { get: () => ({ dataDir }) } : token === LoggerService ? logger : undefined))
    .compile();
  app = module.createNestApplication<NestExpressApplication>();
  app.setGlobalPrefix('/api');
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
  it('takes a package, a zip and a folder', async () => {
    await install('hills');
    await call('post', '/api/themes', 'operator')
      .attach('package', asZip(folder('lake')), 'lake.zip')
      .expect(201);
    const sent = new Map([...folder('sea')].map(([name, data]) => [`sea/${name}`, data]));
    const { body } = await send('/api/themes', 'operator', sent).expect(201);
    expect(body).toEqual({ theme: { id: 'sea', name: 'Theme sea', version: '1.0.0' }, messages: [] });
    const list = await call('get', '/api/themes', 'member').expect(200);
    expect(list.body.manage).toBe(false);
    expect(list.body.themes.map((theme: { id: string }) => theme.id)).toEqual(['hills', 'lake', 'sea']);
    expect(list.body.themes[0]).toMatchObject({ source: 'file', withdrawn: null, problem: null, update: null, bytes: expect.any(Number) });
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
      await call('put', '/api/themes/sign-in', person).send({ theme: null }).expect(denied);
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

describe('without signing in', () => {
  it('shows the theme of the sign-in screen and nothing else', async () => {
    await install('hills');
    await install('lake');
    const mine = await call('put', '/api/themes/mine', 'member').send({ theme: 'lake', mode: 'dark' }).expect(200);
    expect((await call('get', '/api/themes/sign-in').expect(200)).body).toEqual({ theme: null, mode: null, scheme: null, look: null });
    await call('put', '/api/themes/sign-in', 'operator').send({ theme: 'hills', mode: 'light' }).expect(200);

    const signIn = await call('get', '/api/themes/sign-in').expect(200);
    expect(signIn.body).toMatchObject({ theme: 'hills', mode: 'light', look: { id: 'hills' } });
    expect(signIn.text).not.toMatch(/lake|dark|mallory|olivia/);
    const look = await call('get', signIn.body.look.url).expect(200);
    const picture = look.body.assets['assets/hills.png'];
    await call('get', picture).expect(200);

    const hidden = await call('get', mine.body.look.url).expect(401);
    const nothing = await call('get', `/api/themes/files/${'0'.repeat(64)}/theme.json`).expect(401);
    expect(hidden.body).toEqual(nothing.body);
    expect(hidden.headers['cache-control']).toBe('no-store');
    await call('get', mine.body.look.url, 'proxied').expect(401);
    await call('get', mine.body.look.url, 'member').expect(200);
    for (const url of ['/api/themes', '/api/themes/mine', '/api/themes/catalogue']) await call('get', url).expect(401);
    await call('put', '/api/themes/mine').send({ theme: null }).expect(401);

    await call('put', '/api/themes/sign-in', 'operator').send({ theme: null }).expect(200);
    await call('get', picture).expect(401);
  });

  it('does not say why a withdrawn theme is gone', async () => {
    await install('hills');
    await call('put', '/api/themes/sign-in', 'operator').send({ theme: 'hills' }).expect(200);
    await call('put', '/api/themes/hills/withdrawn', 'operator').send({ reason: 'Between us' }).expect(200);
    expect((await call('get', '/api/themes/sign-in')).body).toEqual({ theme: null, mode: null, scheme: null, look: null });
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
    await install('hills', '1.0.1');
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
