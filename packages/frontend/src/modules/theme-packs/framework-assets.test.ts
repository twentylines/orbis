import { expect, test } from 'bun:test';
import type { FrameworkAsset } from '@runtipi/common/schemas/theme-framework-contract';
import { fetchFrameworkAsset, retainFrameworkImage } from './framework-assets';

const document = { id: 'fixture', version: '1.0.0' } as Parameters<typeof retainFrameworkImage>[0];
const asset: FrameworkAsset = {
  id: 'icon',
  kind: 'icon',
  mime: 'image/png',
  path: 'assets/icon.png',
  sha256: 'a'.repeat(64),
  bytes: 3,
  width: 1,
  height: 1,
};
const headers = {
  'Content-Type': asset.mime,
  'Content-Length': String(asset.bytes),
  ETag: `"${asset.sha256}"`,
};

test('asset requests reject a wrong identity, response size, content type, or denial', async () => {
  const fetch = globalThis.fetch;
  const { signal } = new AbortController();
  let response = () => new Response('abc', { headers });
  globalThis.fetch = Object.assign(
    async (path: RequestInfo | URL, options?: RequestInit) => {
      expect(path).toBe('/api/theme-framework/installed/fixture/1.0.0/assets/icon');
      expect(options?.redirect).toBe('error');
      return response();
    },
    { preconnect: fetch.preconnect },
  );
  try {
    expect((await fetchFrameworkAsset(document, asset, signal)).size).toBe(3);
    for (const rejected of [
      () => new Response(null, { status: 403 }),
      () => new Response('abc', { headers: { ...headers, ETag: '"other"' } }),
      () => new Response('ab', { headers }),
      () => new Response('abc', { headers: { ...headers, 'Content-Type': 'text/html' } }),
    ]) {
      response = rejected;
      await expect(fetchFrameworkAsset(document, asset, signal)).rejects.toThrow('asset is unavailable');
    }
  } finally {
    globalThis.fetch = fetch;
  }
});

test('mounted views share one image request and release its object URL after the last view closes', async () => {
  const fetch = globalThis.fetch;
  const revoke = URL.revokeObjectURL;
  const revoked: string[] = [];
  let requests = 0;
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
    revoke(url);
  };
  globalThis.fetch = Object.assign(
    async () => {
      requests++;
      return new Response('abc', { headers });
    },
    { preconnect: fetch.preconnect },
  );
  try {
    const first = retainFrameworkImage(document, asset);
    const second = retainFrameworkImage(document, asset);
    const [url, sameUrl] = await Promise.all([first.prepare(), second.prepare()]);
    expect(url).toMatch(/^blob:/);
    expect(sameUrl).toBe(url);
    expect(requests).toBe(1);
    first.release();
    await Promise.resolve();
    expect(revoked).toEqual([]);
    second.release();
    await Promise.resolve();
    expect(revoked).toEqual([url]);
    const reopened = retainFrameworkImage(document, asset);
    expect(await reopened.prepare()).not.toBe(url);
    expect(requests).toBe(2);
    reopened.release();
    await Promise.resolve();
  } finally {
    URL.revokeObjectURL = revoke;
    globalThis.fetch = fetch;
  }
});

test('verified bytes survive reopening in one session and are purged on removal or logout', async () => {
  const { clearFrameworkAssets } = await import('./framework-assets');
  const controller = new AbortController();
  const session = controller.signal;
  const signal = new AbortController().signal;
  const fetch = globalThis.fetch;
  const verified = { ...asset, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' };
  let reads = 0;
  globalThis.fetch = Object.assign(
    async () => {
      reads++;
      return new Response('abc', { headers: { ...headers, ETag: `"${verified.sha256}"` } });
    },
    { preconnect: fetch.preconnect },
  );
  try {
    const read = (owner: AbortSignal) => fetchFrameworkAsset({ ...document }, verified, signal, owner);
    await read(session);
    await read(session);
    expect(reads).toBe(1);
    clearFrameworkAssets(session);
    await read(session);
    expect(reads).toBe(2);
    controller.abort();
    await expect(read(session)).rejects.toThrow();
    await read(signal);
    expect(reads).toBe(3);
  } finally {
    globalThis.fetch = fetch;
    clearFrameworkAssets(signal);
  }
});
