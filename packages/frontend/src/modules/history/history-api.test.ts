import { afterEach, expect, test } from 'bun:test';
import { cancelRestore, checkMoment, goBack, moveHistory, readHistory, searchMoment, takeOut } from './history-api';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const reviewId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const original = globalThis.fetch;
let calls: { url: string; init?: RequestInit }[] = [];

function answers(...values: Response[]) {
  calls = [];
  globalThis.fetch = Object.assign(
    async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return values.shift() ?? Response.json({ available: false });
    },
    { preconnect: original.preconnect },
  );
}

afterEach(() => {
  globalThis.fetch = original;
});

const history = {
  available: true,
  problem: null,
  locked: false,
  place: { folder: null, state: 'ready', sameDisk: true, freeBytes: 7 },
  keySaved: false,
  schedule: { every: 'day', day: 0, hour: 3, minute: 0 },
  zone: { name: 'Asia/Singapore', offsetMinutes: 480 },
  next: 9,
  run: null,
  moments: [{ id, at: 5, why: 'hand', whole: true, addedBytes: 3, apps: [{ urn: 'photos:store', complete: true, bytes: 55 }] }],
  restore: null,
};
const taken = { id, message: '', percent: 10, createdAt: 1, updatedAt: 2, notes: [], status: 'running', name: '', bytes: 0 };

test('the history is read as it is, and nothing else is accepted', async () => {
  answers(Response.json(history));
  expect(await readHistory()).toEqual(history as never);
  answers(Response.json({ ...history, moments: [{ id: 'x' }] }));
  await expect(readHistory()).rejects.toThrow('unsupported history');
  answers(Response.json({ available: false }));
  expect(await readHistory()).toEqual({ available: false });
});

test('what would be replaced is read before', async () => {
  const check = {
    reviewId,
    moment: id,
    app: null,
    until: 9,
    withoutSafety: true,
    version: '1.0.0',
    installedVersion: '1.0.1',
    bytes: 5,
    apps: [{ urn: 'photos:store', at: 5, bytes: 4, complete: true, empty: false, replaces: true }],
    gone: ['later:store'],
    notes: ['Not included: /films, which a link leads to.'],
  };
  answers(Response.json(check), Response.json({ message: 'Not enough space on /srv.' }, { status: 409 }));
  expect(await checkMoment(id)).toEqual(check);
  expect(calls[0]?.url).toBe('/api/system-backups/history/check');
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ moment: id });
  await expect(checkMoment(id, 'photos:store')).rejects.toThrow('Not enough space');
  answers(Response.json({ ...check, withoutSafety: 'true' }));
  await expect(checkMoment(id)).rejects.toThrow('unsupported history');
  const { reviewId: _, ...unreviewed } = check;
  answers(Response.json(unreviewed));
  await expect(checkMoment(id)).rejects.toThrow('unsupported history');
});

test('going back names one app or the whole server, and shows why it was refused', async () => {
  answers(Response.json(history));
  await goBack({ moment: id, app: 'photos:store', reviewId, credentials: { password: 'secret' } });
  expect(calls[0]?.url).toBe('/api/system-backups/history/back');
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    moment: id,
    app: 'photos:store',
    reviewId,
    confirmation: 'replace',
    credentials: { password: 'secret' },
  });
  answers(Response.json(history));
  await goBack({ moment: id, reviewId, acceptWithoutSafety: true });
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ moment: id, reviewId, acceptWithoutSafety: true, confirmation: 'replace' });
  answers(Response.json({ message: 'This moment is no longer in the history.' }, { status: 409 }));
  await expect(goBack({ moment: id, reviewId })).rejects.toThrow('This moment is no longer in the history.');
});

test('a confirmation refusal identifies the field and keeps the reason the server gave', async () => {
  for (const reason of ['password', 'totp']) {
    const message = reason === 'password' ? 'The account password is incorrect.' : 'The authentication code is incorrect or expired.';
    answers(Response.json({ statusCode: 403, reason, message }, { status: 403 }));
    await expect(goBack({ moment: id, reviewId })).rejects.toMatchObject({ status: 403, reason, message });
  }
});

test('searching a moment and restoring one match keep the app and complete path', async () => {
  const app = 'photos:store';
  const path = 'data/album/photo';
  const found = { items: [{ app, path, name: 'photo', kind: 'file' as const, size: 5, changed: 10 }], more: false };
  const restore = {
    id,
    app,
    path,
    moment: id,
    status: 'running',
    message: 'Reading.',
    updatedAt: 1,
    percent: null,
    canCancel: true,
    safetyMoment: id,
  };
  answers(Response.json(found), Response.json({ ...history, restore }));
  expect(await searchMoment(id, 'photo', new AbortController().signal)).toEqual(found);
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ moment: id, name: 'photo', limit: 100 });
  expect(await goBack({ moment: id, app, path, reviewId })).toMatchObject({ restore });
  expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ moment: id, app, path, reviewId, confirmation: 'replace' });
});

test('a folder on the same drive is only sent with the agreement', async () => {
  const credentials = { password: 'secret' };
  answers(Response.json(history), Response.json(history));
  await moveHistory('/srv/moments', credentials);
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ folder: '/srv/moments', credentials });
  await moveHistory('/srv/moments', credentials, true);
  expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ folder: '/srv/moments', credentials, acceptSameDisk: true });
});

test('a put back is stopped on the restores route, with the password when one was typed', async () => {
  answers(Response.json({ restore: null }, { status: 202 }), Response.json({ restore: null }, { status: 202 }));
  await cancelRestore(id);
  await cancelRestore(id, { password: 'secret', totpCode: '123456' });
  expect(calls.map(({ url }) => url)).toEqual([`/api/system-backups/restores/${id}/cancel`, `/api/system-backups/restores/${id}/cancel`]);
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({});
  expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ password: 'secret', totpCode: '123456' });
});

test('a file nobody wants any more ends on the server, and a failed one says why', async () => {
  const controller = new AbortController();
  const options = { signal: controller.signal, onProgress: () => controller.abort(), onError: () => undefined };
  answers(Response.json(taken));
  await expect(takeOut({ moment: id, path: 'data' }, options)).rejects.toThrow();
  expect(calls.map(({ url }) => url)).toEqual(['/api/system-backups/history/take', `/api/system-backups/history/${id}/cancel`]);
  answers(Response.json({ ...taken, status: 'failed', message: 'The disk is full.' }));
  await expect(takeOut({ moment: id, path: 'data' }, { ...options, signal: new AbortController().signal })).rejects.toThrow('The disk is full.');
});
