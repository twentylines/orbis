import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HttpException } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import { ClusterStateService } from './cluster-state.service';
import { ClusterPairingService } from './cluster-pairing.service';
import { ephemeral, acceptOffer } from '../host-transfer/transfer-channel';
import { post } from './cluster-transport';

vi.unmock('node:fs');
vi.mock('./cluster-transport', async (original) => ({ ...(await original<typeof import('./cluster-transport')>()), post: vi.fn() }));
let root: string;
const address = '192.168.1.30';
const url = 'http://192.168.1.31:8080';
const password = 'only-on-asked-server';
const credentials = { password, totpCode: '123456' };
const verify = vi.fn(async (id: number, supplied: string, totp?: string) => {
  if (id !== 42 || supplied !== password || totp !== credentials.totpCode) throw new Error('secret authentication implementation');
  return { operator: true };
});
function server(internalIp: string, owner: number) {
  const state = new ClusterStateService(
    fromAny({
      get: (key: string) => (key === 'directories' ? { dataDir: path.join(root, internalIp) } : { internalIp, port: 8080, localDomain: 'orbis.lan' }),
    }),
  );
  const users = { getFirstOperator: vi.fn(async () => ({ id: owner })) };
  const pairing = new ClusterPairingService(state, fromAny({ verifySensitiveAction: verify }), fromAny(users));
  return { state, pairing, users };
}
let a: ReturnType<typeof server>;
let b: typeof a;
let lost: string | undefined;
let offline = false;
let dropConfirm = false;
const ask = () => a.pairing.create(1, { url, name: 'Attic', confirmRequest: true });
beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-pair-'));
  a = server(address, 1);
  b = server('192.168.1.31', 42);
  await a.state.create('Home', 'Kitchen');
  vi.mocked(post).mockImplementation(async (origin, endpoint, body) => {
    expect(origin).toBe(url);
    const action = endpoint.split('/').at(-1);
    if (offline || (dropConfirm && action === 'confirm')) throw new Error('Offline');
    const receive = async () => {
      if (action === 'request') return b.pairing.request(body, address);
      if (action === 'reveal') return b.pairing.reveal(body, address);
      if (action === 'recover') return b.pairing.recover(body, address);
      if (action !== 'status' && action !== 'confirm' && action !== 'cancel') throw new Error('Unexpected endpoint');
      return b.pairing.control(action, body, address);
    };
    const reply = await receive();
    if (action === lost) throw new Error('Lost reply');
    return reply;
  });
});
afterEach(async () => {
  lost = undefined;
  offline = false;
  dropConfirm = false;
  vi.useRealTimers();
  a.pairing.onModuleDestroy();
  b.pairing.onModuleDestroy();
  await fs.rm(root, { recursive: true, force: true });
});

it('compares committed keys on both screens, verifies only the receiving owner and establishes both private addresses', async () => {
  const { id, digits } = await ask();
  expect(digits).toMatch(/^\d{6}$/);
  expect(a.pairing.list(1).outgoing).toMatchObject([{ id, digits, name: 'Attic', url }]);
  expect(a.pairing.list(2).outgoing).toEqual([]);
  expect(b.pairing.list(42).incoming).toMatchObject([{ id, digits, name: 'Kitchen', clusterName: 'Home', url: `http://${address}:8080` }]);
  await expect(b.pairing.owner(2)).rejects.toThrow('owner');
  await expect(a.pairing.approve(id, 2, { digits })).rejects.toThrow();
  await expect(b.pairing.decide(id, 42, { ...credentials, digits: 'wrong' }, true)).rejects.toThrow('digits');
  expect(verify).not.toHaveBeenCalled();
  await expect(b.pairing.decide(id, 42, { password, digits }, true)).rejects.toThrow('authentication code');
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  expect((await b.state.read()).role).toBe('standalone');
  await expect(a.pairing.approve(id, 1, { digits: 'wrong' })).rejects.toThrow('digits');
  await expect(a.pairing.approve(id, 1, { digits })).resolves.toMatchObject({ status: 'complete' });
  const admin = await a.state.read();
  const member = await b.state.read();
  const secret = admin.peers[0]?.secret;
  expect(secret).toMatch(/^[a-f0-9]{64}$/);
  expect(admin.peers).toMatchObject([{ name: 'Attic', id: member.id, url }]);
  expect(member.admin).toEqual({ name: 'Kitchen', id: admin.id, secret });
  expect(member.peers).toMatchObject([{ id: admin.id, secret, url: `http://${address}:8080` }]);
  expect(b.pairing.list(42).incoming[0]?.status).toBe('complete');
  const wire = JSON.stringify(vi.mocked(post).mock.calls);
  expect(wire).not.toMatch(/password|totpCode|only-on-asked-server|Kitchen|Attic|digits/);
  expect(JSON.stringify([a.pairing.list(1), b.pairing.list(42), await a.state.describe(), await b.state.describe(), wire])).not.toContain(secret);
  await expect(a.pairing.approve(id, 1, { digits })).rejects.toThrow();
  await expect(b.pairing.decide(id, 42, { ...credentials, digits }, true)).rejects.toThrow();
  const sent = vi.mocked(post).mock.calls.at(-1)?.[2];
  await expect(b.pairing.control('confirm', sent, address)).rejects.toThrow();
});

it('recovers a lost confirmation without repeating membership changes', async () => {
  vi.useFakeTimers();
  const { id, digits } = await ask();
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  lost = 'confirm';
  await a.pairing.approve(id, 1, { digits });
  expect((await b.state.read()).role).toBe('member');
  expect((await a.state.read()).peers).toEqual([]);
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await a.state.read()).peers).toHaveLength(1));
  expect(a.pairing.list(1).outgoing[0]?.status).toBe('complete');
});

async function pairAgain() {
  const { id, digits } = await ask();
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  expect((await a.pairing.approve(id, 1, { digits })).status).toBe('complete');
  expect((await a.state.read()).peers[0]?.secret).toBe((await b.state.read()).admin?.secret);
}

it.each(['request', 'reveal', 'status', 'cancel'])('allows a fresh pairing after losing the %s reply and expiring', async (step) => {
  vi.useFakeTimers();
  lost = step;
  if (step === 'request' || step === 'reveal') await expect(ask()).rejects.toThrow();
  else {
    const { id, digits } = await ask();
    await b.pairing.decide(id, 42, { ...credentials, digits }, true);
    if (step === 'status') await a.pairing.approve(id, 1, { digits });
    else await a.pairing.cancel(id, 1, false);
  }
  vi.setSystemTime(Date.now() + 900_000);
  expect((await a.state.read()).peers).toEqual([]);
  expect((await b.state.read()).role).toBe('standalone');
  lost = undefined;
  await pairAgain();
});

it.each(['main', 'member', 'both', 'neither'])('recovers a committed pairing after expiry and restarting %s', async (restart) => {
  vi.useFakeTimers();
  const { id, digits, expiresAt } = await ask();
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  lost = 'confirm';
  await a.pairing.approve(id, 1, { digits });
  const secret = (await b.state.read()).admin?.secret;
  expect(secret).toBeTruthy();
  await expect(b.pairing.cancel(id, 42, true)).rejects.toThrow();
  offline = true;
  vi.setSystemTime(expiresAt + 900_000);
  a.pairing.list(1);
  b.pairing.list(42);
  if (restart === 'member' || restart === 'both') {
    b.pairing.onModuleDestroy();
    b = server('192.168.1.31', 42);
  }
  if (restart === 'main' || restart === 'both') {
    a.pairing.onModuleDestroy();
    a = server(address, 1);
    await a.pairing.onApplicationBootstrap();
  }
  await vi.advanceTimersByTimeAsync(3000);
  expect((await a.state.read()).peers).toEqual([]);
  offline = false;
  lost = 'recover';
  await vi.advanceTimersByTimeAsync(6000);
  expect(vi.mocked(post).mock.calls.at(-1)?.[1]).toMatch(/recover$/);
  await expect(vi.mocked(post).mock.results.at(-1)?.value).rejects.toThrow('Lost reply');
  expect((await a.state.read()).peers).toEqual([]);
  lost = undefined;
  const paired = firstValueFrom(a.state.members);
  await vi.advanceTimersByTimeAsync(12000);
  await paired;
  expect((await a.state.read()).peers).toMatchObject([{ secret }]);
  expect((await b.state.read()).admin?.secret).toBe(secret);
  await expect(ask()).rejects.toThrow('already paired');
  expect(verify).toHaveBeenCalledTimes(1);
});

it('finishes a pairing both sides approved when only the confirmation got lost', async () => {
  vi.useFakeTimers();
  const { id, digits } = await ask();
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  dropConfirm = true;
  await a.pairing.approve(id, 1, { digits });
  const sent = vi.mocked(post).mock.calls.at(-1)?.[2];
  expect((await b.state.read()).role).toBe('standalone');
  dropConfirm = false;
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await a.state.read()).peers).toHaveLength(1));
  const member = await b.state.read();
  expect(member.admin?.secret).toBe((await a.state.read()).peers[0]?.secret);
  expect(a.pairing.list(1).outgoing[0]?.status).toBe('complete');
  expect(b.pairing.list(42).incoming[0]?.status).toBe('complete');
  await b.pairing.control('confirm', sent, address).catch(() => undefined);
  expect((await b.state.read()).admin).toEqual(member.admin);
});

it('never joins through a lost confirmation once the main server cancelled', async () => {
  vi.useFakeTimers();
  const { id, digits } = await ask();
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  dropConfirm = true;
  await a.pairing.approve(id, 1, { digits });
  dropConfirm = false;
  await a.pairing.cancel(id, 1, false);
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await a.state.read()).confirming).toBeUndefined());
  expect((await b.state.read()).role).toBe('standalone');
  expect(b.pairing.list(42).incoming[0]?.status).toBe('cancelled');
});

it.each(['expire', 'cancel', 'restart'])('releases an undelivered confirmation before pairing again (%s)', async (step) => {
  vi.useFakeTimers();
  const { id, digits, expiresAt } = await ask();
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  dropConfirm = true;
  await a.pairing.approve(id, 1, { digits });
  const sent = vi.mocked(post).mock.calls.at(-1)?.[2];
  expect((await a.state.read()).confirming?.[0]?.id).toBe(id);
  if (step === 'cancel') await b.pairing.cancel(id, 42, true);
  if (step === 'expire') vi.setSystemTime(expiresAt + 1);
  if (step === 'restart') {
    b.pairing.onModuleDestroy();
    b = server('192.168.1.31', 42);
  }
  dropConfirm = false;
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await a.state.read()).confirming).toBeUndefined());
  await b.pairing.control('confirm', sent, address).catch(() => undefined);
  expect((await b.state.read()).role).toBe('standalone');
  expect((await a.state.read()).peers).toEqual([]);
  await pairAgain();
});

it('rejects a changed request, a replayed query and a recovery reply for an older challenge', async () => {
  vi.useFakeTimers();
  const { id, digits } = await ask();
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  lost = 'confirm';
  await a.pairing.approve(id, 1, { digits });
  const pending = (await a.state.read()).confirming?.[0];
  expect(pending).toBeDefined();
  let answer: unknown;
  vi.mocked(post).mockImplementationOnce(async (_, endpoint, body) => {
    expect(endpoint).toMatch(/recover$/);
    answer = await b.pairing.recover(body, address);
    throw new Error('Lost reply');
  });
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(() => expect(answer).toBeDefined());
  const query = vi.mocked(post).mock.calls.at(-1)?.[2];
  await expect(b.pairing.recover({ ...query, id: (await a.state.read()).id }, address)).rejects.toThrow();
  await expect(b.pairing.recover(query, '192.168.1.32')).rejects.toThrow('already been used');
  vi.mocked(post).mockResolvedValueOnce(answer);
  await vi.advanceTimersByTimeAsync(6000);
  expect((await a.state.read()).peers).toEqual([]);
  expect((await a.state.read()).confirming).toEqual([pending]);
  await vi.advanceTimersByTimeAsync(12000);
  await vi.waitFor(async () => expect((await a.state.read()).peers).toEqual([pending?.peer]));
  expect((await a.state.read()).confirming).toBeUndefined();
  const visible = JSON.stringify([vi.mocked(post).mock.calls, answer, await a.state.describe(), await b.state.describe()]);
  expect(visible).not.toContain(pending?.key);
  expect(visible).not.toContain(pending?.peer.secret);
});

async function interrupt() {
  const request = await ask();
  const { id, digits } = request;
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  lost = 'confirm';
  await a.pairing.approve(id, 1, { digits });
  lost = undefined;
  return request;
}

it('ends the screen at expiry and keeps retrying until the member answers', async () => {
  vi.useFakeTimers();
  const { id, expiresAt } = await interrupt();
  vi.setSystemTime(expiresAt);
  expect(a.pairing.list(1).outgoing).toMatchObject([{ id, status: 'expired', message: expect.stringContaining('comes back') }]);
  await expect(a.pairing.cancel(id, 1, false)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await a.state.read()).peers).toHaveLength(1));
});

it('cancels a lost confirmation after restart and retries the exact cancellation after another restart', async () => {
  vi.useFakeTimers();
  const { id } = await interrupt();
  a.pairing.onModuleDestroy();
  a = server(address, 1);
  await a.pairing.onApplicationBootstrap();
  await expect(a.pairing.cancel(id, 2, false)).rejects.toThrow();
  expect(await a.pairing.cancel(id, 1, false)).toMatchObject({ status: 'cancelled' });
  expect((await a.state.read()).confirming).toMatchObject([{ id, cancelled: true }]);
  a.pairing.onModuleDestroy();
  a = server(address, 1);
  await a.pairing.onApplicationBootstrap();
  b.pairing.onModuleDestroy();
  b = server('192.168.1.31', 42);
  lost = 'recover';
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await b.state.read()).role).toBe('standalone'));
  await expect(vi.mocked(post).mock.results.at(-1)?.value).rejects.toThrow('Lost reply');
  const packet = vi.mocked(post).mock.calls.at(-1)?.[2];
  lost = undefined;
  await vi.advanceTimersByTimeAsync(6000);
  await vi.waitFor(async () => expect((await a.state.read()).confirming).toBeUndefined());
  expect((await a.state.read()).peers).toEqual([]);
  await pairAgain();
  const member = await b.state.read();
  await b.pairing.recover(packet, address);
  expect((await b.state.read()).admin).toEqual(member.admin);
});

it('does not add the member when cancellation races a successful confirmation reply', async () => {
  vi.useFakeTimers();
  const { id, digits } = await ask();
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  vi.mocked(post)
    .mockImplementationOnce((_, _path, body) => b.pairing.control('status', body, address))
    .mockImplementationOnce(async (_, _path, body) => {
      const reply = await b.pairing.control('confirm', body, address);
      await a.pairing.cancel(id, 1, false);
      return reply;
    });
  expect((await a.pairing.approve(id, 1, { digits })).status).toBe('cancelled');
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await a.state.read()).confirming).toBeUndefined());
  expect((await a.state.read()).peers).toEqual([]);
  expect((await b.state.read()).role).toBe('standalone');
});

it('allows leaving while a confirmation is unresolved and ignores a late reply', async () => {
  vi.useFakeTimers();
  await interrupt();
  vi.mocked(post).mockImplementationOnce(async (_, _path, body) => {
    const answer = await b.pairing.recover(body, address);
    await a.state.leave();
    return answer;
  });
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await a.state.read()).role).toBe('standalone'));
  expect((await a.state.read()).confirming).toBeUndefined();
  expect((await a.state.read()).peers).toEqual([]);
});

it.each([401, 404])('keeps asking for a day on HTTP %i, then drops only the unresolved entry', async (status) => {
  vi.useFakeTimers();
  await interrupt();
  const member = await b.state.read();
  await a.state.transaction((state) => {
    state.peers.push({ id: 'existing', name: 'Shed', url: 'http://192.168.1.35', insecureLan: false, secret: 'a'.repeat(64) });
  });
  vi.mocked(post).mockRejectedValue(new HttpException('Unknown request', status));
  await vi.advanceTimersByTimeAsync(20_000);
  expect((await a.state.read()).confirming).toHaveLength(1);
  vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
  await vi.advanceTimersByTimeAsync(300_000);
  await vi.waitFor(async () => expect((await a.state.read()).confirming).toBeUndefined());
  expect((await a.state.read()).peers).toMatchObject([{ id: 'existing' }]);
  expect(await b.state.read()).toEqual(member);
});

it('retries the whole list on one timer with growing pauses capped at five minutes', async () => {
  vi.useFakeTimers();
  await interrupt();
  await a.state.transaction((state) => {
    const first = state.confirming?.[0];
    if (!first) throw new Error('Missing confirmation');
    state.confirming?.push({ ...first, id: state.id });
  });
  offline = true;
  vi.mocked(post).mockClear();
  for (const seconds of [3, 6, 12, 24, 48, 96, 192, 300, 300]) {
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(post).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(post).toHaveBeenCalledTimes(2);
    vi.mocked(post).mockClear();
  }
});

it('allows new requests and keeps only the twelve newest unresolved confirmations', async () => {
  vi.useFakeTimers();
  const ids = [];
  for (let index = 0; index < 18; index++) {
    b.pairing.onModuleDestroy();
    b = server('192.168.1.31', 42);
    dropConfirm = true;
    ids.push((await interrupt()).id);
  }
  expect((await a.state.read()).confirming?.map(({ id }) => id)).toEqual(ids.slice(-12));
  expect(a.pairing.list(1).outgoing.filter((job) => job.status === 'approved')).toHaveLength(12);
  b.pairing.onModuleDestroy();
  b = server('192.168.1.31', 42);
  dropConfirm = false;
  await pairAgain();
  expect((await a.state.read()).confirming).toBeUndefined();
});

it('pairs a different server while an earlier member is unreachable', async () => {
  vi.useFakeTimers();
  const { id } = await interrupt();
  await a.state.transaction((state) => {
    const old = state.confirming?.[0];
    if (old) old.target = 'http://192.168.1.33';
  });
  b.pairing.onModuleDestroy();
  b = server('192.168.1.32', 42);
  await pairAgain();
  expect((await a.state.read()).confirming).toMatchObject([{ id }]);
});

it('loads a saved cluster without pairing recovery fields', async () => {
  const state = await a.state.read();
  expect(state).not.toHaveProperty('confirming');
  expect(state).not.toHaveProperty('pairingKey');
  a.pairing.onModuleDestroy();
  a = server(address, 1);
  await a.pairing.onApplicationBootstrap();
  expect(await a.state.read()).toEqual(state);
  await pairAgain();
});

it.each(['peer', 'target', 'neither'])('prunes only unresolved entries matching the newly paired %s', async (match) => {
  vi.useFakeTimers();
  dropConfirm = true;
  const { id } = await interrupt();
  dropConfirm = false;
  b.pairing.onModuleDestroy();
  b = server('192.168.1.31', 42);
  await a.state.transaction((state) => {
    const old = state.confirming?.[0];
    if (!old) throw new Error('Missing confirmation');
    if (match !== 'peer') old.peer.id = state.id;
    if (match !== 'target') old.target = 'http://192.168.1.33';
  });
  await pairAgain();
  expect((await a.state.read()).confirming?.map((item) => item.id) ?? []).toEqual(match === 'neither' ? [id] : []);
});

it.each(['full', 'duplicate'])('undoes only the unresolved enrolment if the cluster is %s', async (reason) => {
  vi.useFakeTimers();
  await interrupt();
  await a.state.transaction((state) => {
    const pending = state.confirming?.[0];
    if (!pending) throw new Error('Missing confirmation');
    for (let i = 0; i < (reason === 'full' ? 12 : 1); i++) {
      state.peers.push({
        ...pending.peer,
        id: reason === 'full' ? String(i) : pending.peer.id,
        url: `http://192.168.2.${i + 1}`,
        secret: 'a'.repeat(64),
      });
    }
  });
  const before = (await a.state.read()).peers;
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await a.state.read()).confirming?.[0]?.cancelled).toBe(true));
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(async () => expect((await a.state.read()).confirming).toBeUndefined());
  expect((await a.state.read()).peers).toEqual(before);
  expect((await b.state.read()).role).toBe('standalone');
});

it('keeps a completed pairing when the main server goes offline past expiry', async () => {
  vi.useFakeTimers();
  await pairAgain();
  const member = await b.state.read();
  a.pairing.onModuleDestroy();
  offline = true;
  vi.setSystemTime(Date.now() + 86_400_000);
  b.pairing.onModuleDestroy();
  b = server('192.168.1.31', 42);
  await b.pairing.onApplicationBootstrap();
  await vi.advanceTimersByTimeAsync(900_000);
  expect(await b.state.read()).toEqual(member);
  await expect(b.pairing.request({ version: 2, commit: ephemeral('cluster').commit }, address)).rejects.toThrow('already belongs');
});

it('supports approval on the requesting screen first and does not trust a changed owner', async () => {
  vi.useFakeTimers();
  const { id, digits } = await ask();
  expect((await a.pairing.approve(id, 1, { digits })).status).toBe('approved');
  await b.pairing.decide(id, 42, { ...credentials, digits }, true);
  b.users.getFirstOperator.mockResolvedValue({ id: 2 });
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(() => expect(a.pairing.list(1).outgoing[0]?.status).toBe('failed'));
  expect((await b.state.read()).role).toBe('standalone');
});

it.each(['reject', 'cancel', 'expire'] as const)('ends both pending requests on %s', async (action) => {
  vi.useFakeTimers();
  const { id, expiresAt } = await ask();
  if (action === 'reject') {
    await b.pairing.decide(id, 42, credentials, false);
    await vi.advanceTimersByTimeAsync(3000);
  } else if (action === 'expire') vi.setSystemTime(expiresAt + 1);
  else await a.pairing.cancel(id, 1, false);
  const status = action === 'reject' ? 'rejected' : action === 'expire' ? 'expired' : 'cancelled';
  expect(a.pairing.list(1).outgoing[0]?.status).toBe(status);
  expect(b.pairing.list(42).incoming[0]?.status).toBe(status);
  expect((await b.state.read()).role).toBe('standalone');
});

it('rejects extra fields, changed commitments, different addresses, duplicate offers and cross-protocol proofs', async () => {
  await expect(a.pairing.create(1, { url, peerCertificatePem: 'secret', confirmRequest: true })).rejects.toThrow();
  const pair = ephemeral('cluster');
  const request = { version: 2, commit: pair.commit };
  await expect(b.pairing.request(request, '127.0.0.1')).rejects.toThrow();
  const offer = await b.pairing.request(request, address);
  await expect(b.pairing.request(request, address)).rejects.toThrow();
  const proof = acceptOffer(pair, offer, { server: { name: 'A', url, id: (await a.state.read()).id }, clusterName: 'Home' }).reveal;
  await expect(b.pairing.reveal(proof, '192.168.1.12')).rejects.toThrow();
  for (const bad of [
    { ...proof, opening: '0'.repeat(64) },
    { ...proof, extra: true },
    { ...proof, key: offer.key },
  ])
    await expect(b.pairing.reveal(bad, address)).rejects.toThrow();
  const transfer = ephemeral();
  const other = '192.168.1.32';
  const reply = await b.pairing.request({ version: 2, commit: transfer.commit }, other);
  await expect(b.pairing.reveal(acceptOffer(transfer, reply, {}).reveal, other)).rejects.toThrow();
  expect(b.pairing.list(42).incoming).toEqual([]);
});
