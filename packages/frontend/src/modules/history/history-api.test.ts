import { afterEach, expect, test } from 'bun:test';
import { checkMoment, goBack, readHistory, takeOut } from './history-api';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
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
  next: 9,
  run: null,
  moments: [{ id, at: 5, why: 'hand', whole: true, addedBytes: 3, apps: [{ urn: 'photos:store', complete: true }] }],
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
    moment: id,
    app: null,
    until: 9,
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
});

test('going back names one app or the whole server, and shows why it was refused', async () => {
  answers(Response.json(history));
  await goBack(id, 'photos:store', { password: 'secret' });
  expect(calls[0]?.url).toBe('/api/system-backups/history/back');
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    moment: id,
    app: 'photos:store',
    confirmation: 'replace',
    credentials: { password: 'secret' },
  });
  answers(Response.json({ message: 'This moment is no longer in the history.' }, { status: 409 }));
  await expect(goBack(id)).rejects.toThrow('This moment is no longer in the history.');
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
