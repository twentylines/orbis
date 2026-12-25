import { afterAll, beforeAll, expect, test } from 'bun:test';
import { client } from '@/api-client/client.gen';
import { followNetworkChange, originAfter } from './network-change';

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
});

function network(states: (string | null)[], next: boolean[] = []) {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      const here = url.startsWith(`${old}/`);
      const answer = here ? (states.length > 1 ? states.shift() : states[0]) : next.length > 1 ? next.shift() : next[0];
      if (!answer) throw new TypeError('Failed to fetch');
      return Response.json(here ? { id: 'a', state: answer, reason: answer === 'undone' ? 'Port 81 is used by "photos".' : null } : {});
    },
    { preconnect: real.fetch.preconnect },
  );
}
const follow = (next: string | null) => followNetworkChange('a', next, new AbortController().signal, 1);

test('it stays, goes to the new address, or tells why nothing changed', async () => {
  network(['running', null, 'running', 'complete']);
  expect(await follow(null)).toBeNull();

  network(['running', null], [false, true]);
  expect(await follow('http://192.168.0.30:81')).toBe('http://192.168.0.30:81');

  network(['running', null, null, 'undone'], [false]);
  await expect(follow('http://192.168.0.30:81')).rejects.toThrow('Port 81 is used by "photos".');

  network(['complete'], [false]);
  expect(await follow('https://home.lan')).toBeNull();
});
