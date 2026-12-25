import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { Express, Request, Response } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { askForwardAuth, forwardAuthProblem, isBeingChecked, isExternalForwardAuth, refuseOwnQuestions } from '../external-forward-auth';

const decide = vi.fn<http.RequestListener>();
const service = http.createServer((req, res) => decide(req, res));
let address = '';
let nobody = '';
beforeAll(async () => {
  const gone = http.createServer();
  await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
  nobody = `http://127.0.0.1:${(gone.address() as AddressInfo).port}/`;
  await new Promise((resolve) => gone.close(resolve));
  await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
});
afterAll(() => service.close());
beforeEach(() => void decide.mockReset());

const orbis = (url: string) => {
  const app: Express = new ExpressAdapter().getInstance();
  app.use(refuseOwnQuestions);
  return app.get('/traefik', (req: Request, res: Response) => void askForwardAuth(url, req, res));
};
const visit = (url: string) =>
  request(orbis(url)).get('/traefik').set({
    cookie: 'authelia_session=abc',
    authorization: 'Bearer stays-here',
    'x-forwarded-host': 'photos.example.com',
    'x-forwarded-proto': 'https',
    'x-forwarded-uri': '/album',
  });

it('knows when another service decides', () => {
  expect(isExternalForwardAuth('http://runtipi:3000/api/auth/traefik')).toBe(false);
  expect(isExternalForwardAuth('')).toBe(false);
  expect(isExternalForwardAuth('https://auth.example.com/api/authz/forward-auth')).toBe(true);
});

it('asks the service about the visitor and passes its answer on', async () => {
  decide.mockImplementation((_, res) => res.writeHead(200, { 'Remote-User': 'jo' }).end('ignored'));
  const allowed = await visit(`${address}/verify`);
  expect([allowed.status, allowed.text, allowed.headers['remote-user']]).toEqual([200, '', 'jo']);
  const asked = decide.mock.calls[0]?.[0];
  expect(asked?.url).toBe('/verify');
  expect(asked?.headers).toMatchObject({
    cookie: expect.stringMatching(/^authelia_session=abc; orbis-forward-auth=[\w-]+$/),
    'x-forwarded-host': 'photos.example.com',
    'x-forwarded-proto': 'https',
    'x-forwarded-uri': '/album',
  });
  expect(asked?.headers.authorization).toBeUndefined();

  decide.mockImplementation((_, res) => res.writeHead(302, { Location: '/login?next=1', 'Set-Cookie': ['a=1', 'b=2'] }).end());
  const refused = await visit(`${address}/verify`);
  expect([refused.status, refused.headers.location]).toEqual([302, `${address}/login?next=1`]);
  expect(refused.headers['set-cookie']).toEqual(['a=1', 'b=2']);
});

it('lets nobody in without an answer', async () => {
  expect((await visit(nobody)).status).toBe(503);
});

it('asks a service that shares its host name with the app', async () => {
  decide.mockImplementation((_, res) => res.writeHead(401).end());
  const visitor = await visit(`${address}/verify`).set('x-forwarded-host', address.slice('http://'.length));
  expect([visitor.status, decide.mock.calls.length]).toEqual([401, 1]);
});

it('recognises itself under any name and behind any path, but not another Orbis', async () => {
  const itself = orbis('https://auth.example.com/verify').listen(0, '127.0.0.1');
  await new Promise((resolve) => itself.once('listening', resolve));
  const { port } = itself.address() as AddressInfo;
  for (const alias of [`127.0.0.1:${port}`, `localhost:${port}`])
    for (const path of ['', '/login', '/traefik']) {
      expect(await forwardAuthProblem(`http://${alias}${path}`, 'example.com')).toMatch(/leads back to Orbis/);
      expect((await visit(`http://${alias}${path}`)).status).toBe(508);
    }
  itself.close();
  decide.mockImplementation((_, res) => res.writeHead(302, { Location: '/login' }).end());
  expect((await visit(address).set('cookie', 'orbis-forward-auth=of-another-one')).status).toBe(302);
});

it('knows which address it is just checking', async () => {
  const host = address.slice('http://'.length);
  let during = false;
  decide.mockImplementation((_, res) => {
    during = isBeingChecked(host);
    res.writeHead(401).end();
  });
  await forwardAuthProblem(address, 'example.com');
  expect([during, isBeingChecked(host)]).toEqual([true, false]);
});

it('refuses an address that cannot decide', async () => {
  const problem = () => forwardAuthProblem(`${address}/verify`, 'example.com');
  for (const [status, said] of [
    [401, undefined],
    [302, undefined],
    [404, undefined],
    [200, /lets everybody in/],
    [502, /error 502/],
    [508, /leads back to Orbis/],
  ] as const) {
    decide.mockImplementation((_, res) => res.writeHead(status, status === 302 ? { Location: '/login' } : {}).end());
    const answer = await problem();
    if (said) expect(answer).toMatch(said);
    else expect(answer).toBeUndefined();
  }
  expect(await forwardAuthProblem(nobody, 'example.com')).toMatch(/does not answer \(ECONNREFUSED\)/);
  expect(await forwardAuthProblem('http://127.0.0.1:1/', 'example.com')).toMatch(/does not answer \(bad port\)/);
});
