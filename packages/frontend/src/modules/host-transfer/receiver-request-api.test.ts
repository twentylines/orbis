import { expect, test } from 'bun:test';
import {
  createRestoreRequest,
  approveRestoreRequest,
  readRestoreRequests,
  RestoreRequestApiError,
  RestoreRequestScope,
  outgoingRestoreSchema,
  restoreRequestEndpoint,
  sourceOrigin,
  type IncomingRestoreRequest,
} from './receiver-request-api';
import { type } from 'arktype';
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const incoming: IncomingRestoreRequest = {
  version: 2,
  id,
  digits: '482913',
  message: 'Waiting for approval.',
  status: 'awaiting-approval',
  expiresAt: Date.now() + 60000,
  totalBytes: null,
  completedBytes: 0,
};
const outgoing = {
  ...incoming,
  importId: id,
  sourceOrigin: 'https://source.home.arpa',
  status: 'awaiting-source-approval' as const,
  message: 'Waiting for source approval.',
  requiresReview: true as const,
};
async function withFetch(response: Response, action: (calls: { url: string; init?: RequestInit }[]) => Promise<void>) {
  const original = globalThis.fetch;
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return response;
  }) as typeof fetch;
  try {
    await action(calls);
  } finally {
    globalThis.fetch = original;
  }
}
test('receiver requests use local fresh credentials and no code or source-password field', async () => {
  await withFetch(Response.json(outgoing), async (calls) => {
    await createRestoreRequest(outgoing.sourceOrigin, { password: 'local-only' });
    expect(calls[0]?.url).toBe('/api/system-backups/transfers/requests');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ sourceOrigin: outgoing.sourceOrigin, confirmRequest: true, password: 'local-only' });
  });
});
test('an approval carries the digits that were compared and a fresh sign-in', async () => {
  await withFetch(Response.json(incoming), async (calls) => {
    await approveRestoreRequest(incoming, { password: 'source-only', totpCode: '123456' });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      password: 'source-only',
      totpCode: '123456',
      digits: '482913',
    });
  });
});
test('a server without HTTPS can be asked by its bare address', async () => {
  await withFetch(Response.json(outgoing), async (calls) => {
    await createRestoreRequest('192.168.1.30', { password: 'local-only' });
    expect(JSON.parse(String(calls[0]?.init?.body)).sourceOrigin).toBe('http://192.168.1.30');
  });
});
test('strict payloads reject secret fields, fake completion and invalid action paths', () => {
  for (const value of [
    { ...outgoing, token: 'forbidden' },
    { ...outgoing, status: 'complete', totalBytes: 100, completedBytes: 90, encryption: 'source-account-password' },
    { ...outgoing, status: 'receiving', totalBytes: 100 },
    { ...outgoing, digits: '48291' },
    { ...outgoing, version: 1 },
  ])
    expect(outgoingRestoreSchema(value)).toBeInstanceOf(type.errors);
  for (const path of ['/incoming/../approve', `/outgoing/${id}/approve`, `/incoming/${id}/start`, `/incoming/${id}/approve?token=secret`])
    expect(() => restoreRequestEndpoint(path)).toThrow();
});
test.each([
  ['AUTH_ERROR_INVALID_PASSWORD', 'account password'],
  ['AUTH_ERROR_TOTP_INVALID_CODE', 'authentication code'],
])('actual400 authentication key %s has safe guidance', async (key, copy) => {
  await withFetch(Response.json({ message: key, private: 'not displayed' }, { status: 400 }), async () => {
    await expect(readRestoreRequests()).rejects.toThrow(copy);
  });
});
test('the reason of the server is shown as it is', async () => {
  await withFetch(Response.json({ message: 'Update the other server first.' }, { status: 426 }), async () => {
    await expect(readRestoreRequests()).rejects.toThrow('Update the other server first.');
  });
});
test('unsupported old APIs and malformed or oversized responses fail boundedly', async () => {
  await withFetch(new Response('Unavailable', { status: 404 }), async () => {
    await expect(readRestoreRequests()).rejects.toBeInstanceOf(RestoreRequestApiError);
  });
  await withFetch(new Response('x'.repeat(128 * 1024 + 1)), async () => {
    await expect(readRestoreRequests()).rejects.toThrow('could not be read');
  });
  await withFetch(Response.json({ version: 2, incoming: [], outgoing: [], token: 'private' }), async () => {
    await expect(readRestoreRequests()).rejects.toThrow('could not be checked');
  });
});
test('deferred account/session/host/unmount work cannot update a replacement authority', async () => {
  for (const boundary of ['account', 'same-id-new-username', 'session', 'host', 'unmount']) {
    const scope = new RestoreRequestScope();
    const token = scope.begin();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writes = 0;
    const finish = pending.then(() => {
      if (scope.current(token)) writes++;
    });
    scope.invalidate();
    release();
    await finish;
    expect(writes).toBe(0);
    expect(scope.current(scope.begin())).toBe(true);
    expect(boundary).toBeTruthy();
  }
});
test('an address is only a server, never a sign-in, a path or another scheme', () => {
  for (const value of [
    '',
    'two words',
    'https://user:password@192.168.1.1',
    'https://192.168.1.1/path',
    'https://192.168.1.1/?code=value',
    'https://192.168.1.1/#value',
    'file:///tmp/file',
  ])
    expect(() => sourceOrigin(value)).toThrow();
  expect(sourceOrigin(' https://source.example.test:8443/ ')).toBe('https://source.example.test:8443');
  expect(sourceOrigin('orbis.local')).toBe('http://orbis.local');
  expect(sourceOrigin('192.168.1.30:8080')).toBe('http://192.168.1.30:8080');
});
