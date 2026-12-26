import { EventEmitter } from 'node:events';
import http from 'node:http';

import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { post } from './cluster-transport';
afterEach(() => vi.restoreAllMocks());
function response(status: number, body: unknown, action = 'request') {
  return vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions, callback: (stream: http.IncomingMessage) => void) => {
    expect(options.hostname).toBe('192.168.1.20');

    expect(options.agent).toBe(false);
    expect(options.headers).not.toHaveProperty('Cookie');
    expect(options.path).toBe(`/api/cluster/pairing/peer/${action}`);
    const request = new EventEmitter() as http.ClientRequest;
    request.end = (() => {
      queueMicrotask(() => {
        const stream = new PassThrough();
        const incoming = stream as unknown as http.IncomingMessage;
        incoming.statusCode = status;
        incoming.once('end', () => request.emit('close'));
        callback(incoming);
        stream.end(JSON.stringify(body));
      });
      return request;
    }) as typeof request.end;
    request.destroy = ((error?: Error) => {
      request.emit('close');
      if (error) request.emit('error', error);
      return request;
    }) as typeof request.destroy;
    return request;
  }) as typeof http.request);
}
const ask = () => post('http://192.168.1.20', '/api/cluster/pairing/peer/request', { version: 2, commit: 'a'.repeat(64) });
it.each([301, 302, 307, 308])('never follows redirect %s', async (status) => {
  const spy = response(status, { location: 'https://unrelated.example' });
  await expect(ask()).rejects.toThrow('refused');
  expect(spy).toHaveBeenCalledTimes(1);
});
it('reports unsupported remote versions without exposing a proxy body', async () => {
  response(404, { message: 'private router details' });
  await expect(ask()).rejects.toThrow('Update Orbis on the other server');
});
it('reports a LAN refusal to the owner without forwarding text from the peer', async () => {
  response(403, { message: 'Use a private LAN connection.', detail: 'private router details' });
  await expect(ask()).rejects.toMatchObject({
    status: 403,
    message: 'The other server could not verify the private LAN connection. Update Orbis on that server and use its local address.',
  });
});
it('does not mistake an unrelated 403 for an Orbis LAN refusal', async () => {
  response(403, { message: 'private router details' });
  await expect(ask()).rejects.toMatchObject({ status: 403, message: 'The other server refused pairing. Check its address and proxy settings.' });
});
it.each([401, 404])('preserves HTTP %i for an unknown recovery request', async (status) => {
  response(status, { message: 'private router details' }, 'recover');
  await expect(post('http://192.168.1.20', '/api/cluster/pairing/peer/recover', {})).rejects.toMatchObject({
    status,
    message: 'Unknown pairing request.',
  });
});
it('reports throttling without passing through secrets', async () => {
  response(429, { message: 'private limiter details' });
  await expect(ask()).rejects.toMatchObject({ status: 429, message: 'Too many pairing requests. Wait a minute.' });
});
it('pins the private destination and sends no browser credentials', async () => {
  const spy = response(200, { version: 2 });
  await expect(ask()).resolves.toEqual({ version: 2 });
  const options = spy.mock.calls[0]?.[0] as http.RequestOptions;
  const callback = vi.fn();
  (options.lookup as (...args: unknown[]) => void)('192.168.1.20', {}, callback);
  expect(callback).toHaveBeenCalledWith(null, '192.168.1.20', 4);
});
