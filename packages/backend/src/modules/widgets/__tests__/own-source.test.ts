import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchOwnSource, pickValues, type Secret, secretFinder } from '../own-source';
import { NotAvailable } from '../shared-reading';
import * as addresses from '../public-address';

const open: net.Server[] = [];
async function listen(server: net.Server, host = '127.0.0.1', port = 0) {
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
  open.push(server);
  return (server.address() as AddressInfo).port;
}
/** An app of this server: the address is known to Orbis, so nothing is looked up. */
async function app(answer: http.RequestListener) {
  const port = await listen(http.createServer(answer));
  return { url: new URL(`http://no-such-name.invalid:${port}/api/status?short=1`), address: '127.0.0.1' };
}
const limits = { timeout: 1500, bytes: 2000 };
const key =
  (value: string, header = 'X-Key') =>
  async (): Promise<Secret> => ({ label: 'API key', header, value });
const never = () => Promise.reject(new Error('nothing may be looked up'));

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(open.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

it.each([
  '127.0.0.1',
  '10.0.0.5',
  '172.17.0.1',
  '192.168.0.30',
  '169.254.169.254',
  '100.100.100.100',
  '0.0.0.0',
  '224.0.0.1',
  '::1',
  '::',
  'fe80::1',
  'fd7a:115c:a1e0::1',
  '::ffff:192.168.0.30',
  '::ffff:c0a8:1e',
  '64:ff9b::a00:1',
  '2002:c0a8:1e::1',
  'fe80::1%eth0',
  'localhost',
])('never counts %s as an address on the internet', (address) => expect(addresses.isPublicAddress(address)).toBe(false));
it.each(['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111'])('counts %s as one', (address) => expect(addresses.isPublicAddress(address)).toBe(true));

it('does not ask names that lead into the home network, even when only one answer does', async () => {
  const ask = (...found: string[]) =>
    fetchOwnSource({ url: new URL('https://rates.example/v1') }, key('k'), limits, async () =>
      found.map((address) => ({ address, family: net.isIP(address) })),
    );
  const connect = vi.spyOn(net, 'connect');
  await expect(ask('192.168.0.30')).rejects.toThrow('rates.example leads to a device in a private network');
  await expect(ask('93.184.216.34', '127.0.0.1')).rejects.toThrow('private network');
  await expect(ask('::ffff:10.0.0.1')).rejects.toThrow('private network');
  await expect(ask()).rejects.toThrow('cannot be found on the internet');
  for (const literal of ['https://192.168.0.30/', 'https://[::1]/', 'https://2130706433/', 'https://0x7f.1/'])
    await expect(fetchOwnSource({ url: new URL(literal) }, undefined, limits, never)).rejects.toThrow('private network');
  await expect(fetchOwnSource({ url: new URL('http://rates.example/') }, undefined, limits, never)).rejects.toThrow('only asks https://');
  expect(connect).not.toHaveBeenCalled();
});

it('connects to the very address it checked, whatever the name says a moment later', async () => {
  vi.spyOn(addresses, 'isPublicAddress').mockImplementation((address) => address === '127.0.0.2');
  const reached: string[] = [];
  const note = (name: string) =>
    net.createServer((socket) => {
      reached.push(name);
      socket.destroy();
    });
  // The same port has to be free on both addresses.
  let port = 0;
  for (let attempt = 0; !port && attempt < 20; attempt++) {
    const free = await listen(note('inside'));
    port = await listen(note('checked'), '127.0.0.2', free).catch(() => 0);
  }
  const answers = ['127.0.0.2', '127.0.0.1'];
  const resolve = vi.fn(async () => [{ address: answers.shift() ?? '127.0.0.1', family: 4 }]);
  await expect(fetchOwnSource({ url: new URL(`https://rates.example:${port}/`) }, undefined, limits, resolve)).rejects.toThrow(
    'could not be reached',
  );
  expect(resolve).toHaveBeenCalledOnce();
  expect(reached).toEqual(['checked']);
});

it('sends the secret only in its header, and no cookies or names of this server', async () => {
  const seen = vi.fn();
  const place = await app((request, response) => {
    seen(request.method, request.url, request.headers);
    response.end('{"ok":true}');
  });
  expect(await fetchOwnSource(place, async () => ({ label: 'Key', header: 'Authorization', before: 'Bearer ', value: 'k' }), limits, never)).toEqual({
    ok: true,
  });
  expect(seen).toHaveBeenCalledWith('GET', '/api/status?short=1', {
    accept: 'application/json',
    'accept-encoding': 'identity',
    authorization: 'Bearer k',
    connection: 'close',
    host: place.url.host,
    'user-agent': 'Orbis widget',
  });
});

it('never follows an answer that points somewhere else', async () => {
  const inside = vi.fn();
  const target = await app((_request, response) => {
    inside();
    response.end('{}');
  });
  for (const status of [301, 302, 303, 307, 308]) {
    const place = await app((_request, response) => response.writeHead(status, { location: `http://127.0.0.1:${target.url.port}/` }).end());
    await expect(fetchOwnSource(place, undefined, limits, never)).rejects.toThrow('points to another address');
  }
  expect(inside).not.toHaveBeenCalled();
});

it('stops at the limits for size and time', async () => {
  const announced = await app((_request, response) => response.writeHead(200, { 'content-length': '5000000' }).end('['));
  await expect(fetchOwnSource(announced, undefined, limits, never)).rejects.toThrow('sent more than 2 KB');
  const endless = await app((_request, response) => {
    const more = setInterval(() => response.write('1,'.repeat(400)), 5);
    response.on('close', () => clearInterval(more));
  });
  await expect(fetchOwnSource(endless, undefined, limits, never)).rejects.toThrow('sent more than 2 KB');
  // Every byte arrives in time, the whole answer does not.
  const slow = await app((_request, response) => {
    const more = setInterval(() => response.write(' '), 20);
    response.on('close', () => clearInterval(more));
  });
  await expect(fetchOwnSource(slow, undefined, { timeout: 300, bytes: 2000 }, never)).rejects.toThrow('did not answer within');
  await expect(
    fetchOwnSource({ url: new URL('https://rates.example/') }, undefined, { timeout: 100, bytes: 10 }, () => new Promise(() => undefined)),
  ).rejects.toThrow('did not answer within');
});

it('says in plain words what is wrong, without the address or the secret', async () => {
  const cases: [http.RequestListener, string][] = [
    [(_request, response) => response.writeHead(401).end('token-from-answer'), 'refused the request (401)'],
    [(_request, response) => response.writeHead(404).end(), 'nothing at this address'],
    [(_request, response) => response.writeHead(429).end(), 'asked too often'],
    [(_request, response) => response.writeHead(500).end(), 'answered with an error (500)'],
    [(_request, response) => response.end('<html>'), 'did not answer with JSON'],
    [(_request, response) => response.writeHead(200, { 'content-encoding': 'gzip' }).end('{}'), 'compressed answer'],
    [(_request, response) => response.writeHead(200, { 'content-length': '10' }).write('{', () => response.destroy()), 'The app'],
  ];
  for (const [answer, message] of cases) {
    const error: Error = await fetchOwnSource(await app(answer), key('my-secret'), limits, never).then(
      () => new Error('it worked'),
      (reason) => reason,
    );
    expect(error.message).toContain(message);
    expect(error.message).not.toMatch(/my-secret|token-from-answer|127\.0\.0\.1|invalid/);
  }
  await expect(fetchOwnSource({ url: new URL('http://gone.invalid:1/'), address: '127.0.0.1' }, undefined, limits, never)).rejects.toThrow(
    'could not be reached',
  );
});

it('keeps only the named values, in the promised types', () => {
  const answer = {
    token: 'private',
    data: { price: '12.5', up: true, name: '  a\u202e\nb  ', at: 1_800_000_000, level: 'fatal', items: [{ t: 'one', p: 5 }, { t: { deep: 1 } }, 7] },
  };
  const values = {
    price: ['number', 'data.price'],
    up: ['flag', 'data.up'],
    name: ['text', 'data.name'],
    at: ['time', 'data.at'],
    level: ['level', 'data.level'],
    none: ['number', 'data.nothing.here'],
    odd: ['text', 'constructor.name'],
  };
  const source = {
    values: Object.fromEntries(Object.entries(values).map(([name, [type, from]]) => [name, { type, from }])),
    lists: { items: { from: 'data.items', limit: 2, fields: { title: { type: 'text', from: 't' }, percent: { type: 'percent', from: 'p' } } } },
  } as unknown as Parameters<typeof pickValues>[0];
  expect(pickValues(source, answer)).toEqual({
    values: { 'own.price': 12.5, 'own.up': true, 'own.name': 'a b', 'own.at': 1_800_000_000_000 },
    lists: { 'own.items': [{ title: 'one', percent: 5 }, {}] },
  });
  expect(() => pickValues(source, { other: 1 })).toThrow('holds nothing under the names');
});

it('sends a secret as a named value of the address when the service wants it there', async () => {
  const seen = vi.fn();
  const place = await app((request, response) => {
    seen(request.url, Object.values(request.headers).join(' '));
    response.end('{}');
  });
  await fetchOwnSource(place, async () => ({ label: 'Key', query: 'appid', value: 'a&b=c' }), limits, never);
  expect(seen).toHaveBeenCalledWith('/api/status?short=1&appid=a%26b%3Dc', expect.not.stringContaining('a&b'));
});

it('sends nothing when the approval ends while the name is still looked up', async () => {
  vi.spyOn(addresses, 'isPublicAddress').mockReturnValue(true);
  const reached = vi.fn();
  const port = await listen(net.createServer(reached));
  let approved = true;
  const asked = fetchOwnSource(
    { url: new URL(`https://rates.example:${port}/`) },
    async () => {
      if (!approved) throw new NotAvailable('This widget was changed.');
      return undefined;
    },
    limits,
    async () => {
      approved = false;
      return [{ address: '127.0.0.1', family: 4 }];
    },
  );
  await expect(asked).rejects.toThrow('This widget was changed.');
  expect(reached).not.toHaveBeenCalled();
});

it('shows nothing of an answer that repeats the secret, in whatever form', () => {
  const value = 'sk-Very/secret+Key 42?'.replace(' ', '_');
  const secret: Secret = { label: 'API key', header: 'Authorization', before: 'Bearer ', value };
  const base64 = (text: string) => Buffer.from(text).toString('base64');
  const source = {
    values: { echo: { type: 'text', from: 'echo' }, ok: { type: 'number', from: 'ok' } },
    lists: {},
  } as unknown as Parameters<typeof pickValues>[0];
  const forms = [
    value,
    `Bearer ${value}`,
    `headers: {"authorization":"Bearer ${value.toUpperCase()}"}`,
    `/v1?key=${encodeURIComponent(value)}&x=1`,
    [...value].join('\u200b'),
    Buffer.from(`x${value}`).toString('hex'),
    ...['', 'a', 'ab', 'Bearer '].map((before) => base64(`${before}${value} and more`)),
    Buffer.from(`user:${value}`).toString('base64url'),
    `${'long '.repeat(100)}${value}`,
  ];
  for (const echo of forms) expect(() => pickValues(source, { echo, ok: 1 }, secret), echo).toThrow('repeats your "API key" under "echo"');
  expect(pickValues(source, { echo: 'fine', ok: 1, other: value }, secret).values).toEqual({ 'own.echo': 'fine', 'own.ok': 1 });

  const basic = secretFinder({ value: base64('anna:open sesame') });
  expect([basic('open sesame'), basic('anna:open sesame'), basic('anna')]).toEqual([true, true, false]);
  const short = secretFinder({ value: base64('anna:4821') });
  expect([short(4821), short('PIN 4821 accepted'), short('482')]).toEqual([true, true, false]);
  expect(secretFinder({ value: '48213377' })(48213377)).toBe(true);
});
