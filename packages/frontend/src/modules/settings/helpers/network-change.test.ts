import { afterAll, beforeAll, expect, test } from 'bun:test';
import { client } from '@/api-client/client.gen';
import { followNetworkChange, originAfter, unreadableAddress, watchUnreadableAddress } from './network-change';

const old = 'http://192.168.0.30';
const real = { fetch: globalThis.fetch, config: client.getConfig() };
beforeAll(() => void client.setConfig({ baseUrl: old }));
afterAll(() => {
  globalThis.fetch = real.fetch;
  client.setConfig({ baseUrl: real.config.baseUrl });
});

const before = { domain: 'example.com', localDomain: 'orbis.lan', listenIp: '0.0.0.0', port: 80, sslPort: 443 };

test('the page moves with the port, name or address it was opened with, and only then', () => {
  const moved = (page: string, change: Partial<typeof before>, from = before) =>
    originAfter(new URL(page) as unknown as Location, from, { ...from, ...change });
  expect(moved('http://192.168.0.30/settings', { port: 8080 })).toBe('http://192.168.0.30:8080');
  expect(moved('http://192.168.0.30:8080/settings', { port: 80 }, { ...before, port: 8080 })).toBe('http://192.168.0.30');
  expect(moved('http://192.168.0.30/settings', { sslPort: 8443 })).toBeNull();
  expect(moved('https://orbis.lan/settings', { sslPort: 8443, port: 81 })).toBe('https://orbis.lan:8443');
  expect(moved('https://orbis.lan/settings', { localDomain: 'home.lan' })).toBe('https://home.lan');
  expect(moved('http://192.168.0.30/settings', { localDomain: 'home.lan' })).toBeNull();
  expect(moved('https://orbis.family.net/settings', { domain: 'cloud.family.net' }, { ...before, domain: 'orbis.family.net', sslPort: 8443 })).toBe(
    'https://cloud.family.net',
  );
  expect(moved('http://192.168.0.30/settings', { listenIp: '10.0.0.5' })).toBe('http://10.0.0.5');
  expect(moved('http://192.168.0.30/settings', { listenIp: '127.0.0.1' })).toBeNull();
  expect(moved('http://127.0.0.1/settings', { port: 8080 })).toBe('http://127.0.0.1:8080');

  const remote = (page: string, address: string | null) =>
    originAfter(new URL(page) as unknown as Location, before, { ...before, listenIp: '192.168.0.30', sslPort: 444 }, address);
  expect(remote('https://home.tail1234.ts.net/settings', 'https://home.tail1234.ts.net:8443/')).toBe('https://home.tail1234.ts.net:8443');
  expect(remote('https://home.tail1234.ts.net:8443/settings', 'https://home.tail1234.ts.net:8443/')).toBeNull();
  expect(remote('https://home.tail1234.ts.net/settings', null)).toBeNull();
  expect(remote('http://10.0.0.5/settings', 'https://home.tail1234.ts.net:8443/')).toBe('http://192.168.0.30');
});

type Said = 'running' | 'complete' | 'undone' | null;
function network(here: Said[], there: Said[] = [null]) {
  const asked: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      if (!(input instanceof Request)) throw new TypeError('Failed to fetch');
      const said = input.url.startsWith(`${old}/`) ? here : there;
      if (said === there) asked.push(input.url);
      const state = said.length > 1 ? said.shift() : said[0];
      if (!state) throw new TypeError('Failed to fetch');
      const reason = state === 'undone' && said === here ? 'Port 81 is used by "photos".' : null;
      return Response.json({ id: 'a', state, reason, tailnetAddress: null });
    },
    { preconnect: real.fetch.preconnect },
  );
  return asked;
}
const unreadable: (string | null)[] = [];
watchUnreadableAddress(() => unreadable.push(unreadableAddress()));
/** Every look at the clock is one second later. */
const follow = (next: string | null) => {
  let seconds = 0;
  unreadable.length = 0;
  return followNetworkChange({
    id: 'a',
    tailnetAddress: null,
    moved: () => next,
    signal: new AbortController().signal,
    pause: 0,
    now: () => 1000 * seconds++,
  });
};
const next = 'http://192.168.0.30:81';

test('it stays, goes to the new address, or tells why nothing changed', async () => {
  network(['running', null, 'running', 'complete']);
  expect(await follow(null)).toBeNull();

  const asked = network(['running', null], [null, 'running', 'running', 'running', 'running', 'complete']);
  expect(await follow(next)).toBe(next);
  expect(asked).toEqual(Array(6).fill(`${next}/api/user-settings/network/a`));

  network(['running', null, null, 'undone']);
  await expect(follow(next)).rejects.toThrow('Port 81 is used by "photos".');

  network(['complete']);
  expect(await follow('https://home.lan')).toBeNull();
});

test('a new address that answers is not opened while the change can still be taken back', async () => {
  network([null, null, null, null, null, null, 'undone'], ['running', 'running', 'running', 'running', 'running', null]);
  await expect(follow(next)).rejects.toThrow('photos');
  network([null, null, null, null, null, 'undone'], ['running', 'running', 'running', 'running', 'undone', null]);
  await expect(follow(next)).rejects.toThrow('photos');
  network([null], ['running', 'undone']);
  await expect(follow(next)).rejects.toThrow('the old settings are back');
});

test('it stays as long as the change runs, and says what to do about an address it cannot read', async () => {
  network([...Array<Said>(300).fill('running'), 'complete']);
  expect(await follow(null)).toBeNull();
  network([null]);
  await expect(follow(null)).rejects.toThrow('no longer answers');

  network(['running', null], [...Array<Said>(400).fill(null), 'complete']);
  expect(await follow(next)).toBe(next);
  expect(unreadable).toEqual([next, null]);
  network(['running', null], [...Array<Said>(5).fill(null), 'complete']);
  expect(await follow(next)).toBe(next);
  expect(unreadable).toEqual([]);
});
