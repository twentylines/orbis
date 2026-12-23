import { afterEach, expect, mock, test } from 'bun:test';
import { readAccountSecurity } from './account-security-api';
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
test('account policy transport uses the current session', async () => {
  const fetcher = mock(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ version: 1, revision: 1, requireCaptureAuthentication: true }),
  );
  globalThis.fetch = fetcher as unknown as typeof fetch;
  expect(await readAccountSecurity(new AbortController().signal)).toMatchObject({ requireCaptureAuthentication: true });
  expect(fetcher.mock.calls[0]?.[0]).toBe('/api/account-security');
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
});
