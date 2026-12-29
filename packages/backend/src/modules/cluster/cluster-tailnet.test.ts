import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HttpException } from '@nestjs/common';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TranslatableError } from '@/common/error/translatable-error';
import { readHostSocket } from '../system/host-socket';
import { ClusterPairingService } from './cluster-pairing.service';
import { ClusterStateService } from './cluster-state.service';
import { ClusterTailnetService } from './cluster-tailnet.service';
import { ClusterNotCarriedOutException, ClusterSuspendedException, clusterRequest, overTailnet, post } from './cluster-transport';

vi.unmock('node:fs');
vi.mock('../system/host-socket', () => ({ readHostSocket: vi.fn() }));
vi.mock('./cluster-transport', async (original) => {
  const module = await original<typeof import('./cluster-transport')>();
  return { ...module, post: vi.fn(), clusterRequest: vi.fn() };
});

const ips = { a: '100.70.0.1', b: '100.70.0.2' };
const lans = { a: '192.168.1.30', b: '10.4.0.9' };
const lost = () => new ClusterNotCarriedOutException('Cannot reach the paired server.', 'unreachable');
let root: string;
let sameHome: boolean;
let code: string | undefined;
const verify = vi.fn(async (_id: number, password: string, totp?: string) => {
  if (password !== 'password-of-b') throw new TranslatableError('AUTH_ERROR_INVALID_PASSWORD', {}, 400);
  if (totp !== code) throw new TranslatableError('AUTH_ERROR_TOTP_INVALID_CODE', {}, 400);
  return { operator: true };
});

async function server(which: 'a' | 'b') {
  const config = {
    get: (key: string) =>
      key === 'directories' ? { dataDir: path.join(root, which) } : { internalIp: lans[which], port: 80, localDomain: `${which}.lan` },
  };
  const state = new ClusterStateService(fromAny(config));
  const tailnet = new ClusterTailnetService(state, fromAny(config));
  vi.mocked(readHostSocket).mockImplementationOnce(async (_socket, _endpoint, parse) =>
    parse({ version: 1, own: { address: ips[which] }, peers: [{ address: which === 'a' ? ips.b : ips.a }, { address: '8.8.8.8' }] }),
  );
  await tailnet.ready();
  const pairing = new ClusterPairingService(
    state,
    fromAny({ verifySensitiveAction: verify }),
    fromAny({ getFirstOperator: async () => ({ id: 7 }) }),
  );
  return { state, tailnet, pairing };
}
let a: Awaited<ReturnType<typeof server>>;
let b: typeof a;

beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-tailnet-'));
  sameHome = false;
  code = undefined;
  vi.mocked(readHostSocket).mockImplementation(async (_socket, _endpoint, parse) =>
    parse({ version: 1, peers: [{ address: ips.b }, { address: '8.8.8.8' }] }),
  );
  a = await server('a');
  b = await server('b');
  await b.state.nameServer('Attic');
  await a.state.create('Home', 'Kitchen');
  vi.mocked(post).mockImplementation(async (origin, endpoint, body) => {
    const { hostname } = new URL(origin);
    const from = hostname === ips.b ? ips.a : hostname === lans.b && sameHome ? lans.a : undefined;
    if (!from) throw lost();
    const action = endpoint.split('/').at(-1);
    if (action === 'hello') return b.tailnet.greet(from);
    if (action === 'request' || action === 'reveal' || action === 'allow') return b.pairing[action](body, from);
    if (action === 'status' || action === 'confirm' || action === 'cancel') return b.pairing.control(action, body, from);
    throw new Error('Unexpected endpoint');
  });
});
afterEach(async () => {
  a.pairing.onModuleDestroy();
  b.pairing.onModuleDestroy();
  await fs.rm(root, { recursive: true, force: true });
});
const ask = async () => {
  const [found] = await a.pairing.tailnet();
  return a.pairing.create(7, { url: found?.url, confirmRequest: true });
};

it('finds a free server in the tailnet and pairs with nothing but its password', async () => {
  const id = (await b.state.read()).id;
  expect(await a.pairing.tailnet()).toEqual([{ id, name: 'Attic', url: `http://${ips.b}`, lan: `http://${lans.b}` }]);
  const job = await ask();
  expect(job).toMatchObject({ status: 'awaiting-approval', ask: 'password' });
  await expect(a.pairing.unlock(job.id, 8, { password: 'password-of-b' })).rejects.toThrow();
  await expect(a.pairing.unlock(job.id, 7, { password: 'wrong' })).rejects.toThrow('Wrong password.');
  expect((await b.state.read()).role).toBe('standalone');
  expect(await a.pairing.unlock(job.id, 7, { password: 'password-of-b' })).toMatchObject({ status: 'complete' });
  const [main, member] = [await a.state.read(), await b.state.read()];
  expect(main.peers).toMatchObject([{ id, name: 'Attic', url: `http://${ips.b}` }]);
  expect(member).toMatchObject({ role: 'member', admin: { id: main.id }, peers: [{ url: `http://${ips.a}` }] });
  expect(JSON.stringify(vi.mocked(post).mock.calls)).not.toContain('password-of-b');
  expect(await a.pairing.tailnet()).toEqual([]);
});

it('keeps the home addresses for two servers in the same home', async () => {
  sameHome = true;
  const job = await ask();
  await a.pairing.unlock(job.id, 7, { password: 'password-of-b' });
  expect((await a.state.read()).peers[0]?.url).toBe(`http://${lans.b}`);
  expect((await b.state.read()).peers[0]?.url).toBe(`http://${lans.a}`);
});

it('asks for the code of an owner who uses one', async () => {
  code = '123456';
  const { id } = await ask();
  expect(await a.pairing.unlock(id, 7, { password: 'password-of-b' })).toMatchObject({ status: 'awaiting-approval', ask: 'code' });
  await expect(a.pairing.unlock(id, 7, { password: 'password-of-b', totpCode: '000000' })).rejects.toThrow('Wrong code.');
  expect(await a.pairing.unlock(id, 7, { password: 'password-of-b', totpCode: code })).toMatchObject({ status: 'complete' });
});

it('takes a password only from the tailnet, and compares digits everywhere else', async () => {
  sameHome = true;
  const job = await a.pairing.create(7, { url: `http://${lans.b}`, confirmRequest: true });
  expect(job.ask).toBeUndefined();
  await expect(a.pairing.unlock(job.id, 7, { password: 'password-of-b' })).rejects.toThrow();
  await expect(b.pairing.allow({ id: job.id, seq: 2, data: '' }, lans.a)).rejects.toThrow('expired or unavailable');
  expect(verify).not.toHaveBeenCalled();
  expect(await b.tailnet.greet(lans.a)).toEqual({ product: 'orbis', version: 1, id: expect.any(String) });
});

it('reaches a paired server through the tailnet while its home address leads nowhere, and keeps the address', async () => {
  sameHome = true;
  const job = await ask();
  await a.pairing.unlock(job.id, 7, { password: 'password-of-b' });
  const id = (await b.state.read()).id;
  const origins: string[] = [];
  let away = true;
  vi.mocked(clusterRequest).mockImplementation(async (origin) => {
    origins.push(new URL(origin).hostname);
    if (away && origin.includes(lans.b)) throw lost();
    return 'done';
  });
  expect(await a.state.send(id, { action: 'read' })).toBe('done');
  expect(await a.state.send(id, { action: 'read' })).toBe('done');
  expect(origins).toEqual([lans.b, ips.b, ips.b]);
  expect((await a.state.read()).peers[0]?.url).toBe(`http://${lans.b}`);
  away = false;
  vi.useFakeTimers({ now: Date.now() + 6 * 60_000, toFake: ['Date'] });
  origins.length = 0;
  await a.state.send(id, { action: 'read' });
  expect(origins).toEqual([lans.b]);
  vi.useRealTimers();
});

it('never repeats a request that may have been carried out', async () => {
  sameHome = true;
  const job = await ask();
  await a.pairing.unlock(job.id, 7, { password: 'password-of-b' });
  const id = (await b.state.read()).id;
  for (const error of [
    new HttpException('Connection closed', 503),
    new ClusterSuspendedException(),
    new ClusterNotCarriedOutException('No', 'refused'),
  ]) {
    vi.mocked(clusterRequest).mockReset().mockRejectedValue(error);
    await expect(a.state.send(id, { action: 'command' })).rejects.toBe(error);
    expect(clusterRequest).toHaveBeenCalledTimes(1);
  }
});

it('works as before without Tailscale', async () => {
  vi.mocked(readHostSocket).mockResolvedValue({ peers: [] });
  const c = new ClusterStateService(
    fromAny({ get: (key: string) => (key === 'directories' ? { dataDir: path.join(root, 'c') } : { internalIp: lans.a, port: 80 }) }),
  );
  const tailnet = new ClusterTailnetService(c, fromAny({ get: () => ({ port: 80 }) }));
  expect(await tailnet.free()).toEqual([]);
  expect(await tailnet.find('any')).toBeUndefined();
  expect(c.address(await c.read(), `http://${ips.b}`)).toBe(`http://${lans.a}`);
});

it('knows addresses of the tailnet', () => {
  for (const yes of ['http://100.64.0.1', 'https://attic.example.ts.net', 'http://[fd7a:115c:a1e0::5]:80']) expect(overTailnet(yes)).toBe(true);
  for (const no of ['http://100.63.0.1', 'http://100.128.0.1', 'http://192.168.1.2', 'https://ts.net.example', ''])
    expect(overTailnet(no)).toBe(false);
});
