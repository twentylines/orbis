import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compressedAssets } from '../../static-assets';

describe('Dashboard files', () => {
  let root: string;
  let address: string;
  let close: () => void;
  const files = { 'index.html': '<!doctype html><p>Orbis</p>', 'assets/main-abcd1234.js': 'export const orbis = 1;' };

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-static-'));
    await fs.mkdir(path.join(root, 'assets'));
    for (const [name, text] of Object.entries(files)) {
      await fs.writeFile(path.join(root, name), text);
      await fs.writeFile(path.join(root, `${name}.br`), brotliCompressSync(text));
      await fs.writeFile(path.join(root, `${name}.gz`), gzipSync(text));
    }
    const app = new ExpressAdapter().getInstance();
    app.use(compressedAssets(root));
    app.use((_request: Request, response: Response) => void response.status(404).send('not ours'));
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(async () => {
    close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const get = (url: string, encoding = 'br') => fetch(address + url, { headers: { 'accept-encoding': encoding } });

  it.each(['/', '/index.html', '/dashboard', '/apps/store/jellyfin'])('sends the page compressed and never lets it go stale at %s', async (url) => {
    for (const encoding of ['br', 'gzip']) {
      const response = await get(url, encoding);
      expect(response.headers.get('content-encoding')).toBe(encoding);
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(response.headers.get('cache-control')).toBe('no-cache');
      expect(await response.text()).toBe(files['index.html']);
    }
  });

  it('keeps the page and the scripts apart', async () => {
    const response = await get('/assets/main-abcd1234.js');
    expect(response.headers.get('content-type')).toContain('javascript');
    expect(response.headers.get('cache-control')).toContain('immutable');
    expect(await response.text()).toBe(files['assets/main-abcd1234.js']);
  });

  it.each(['/api/apps', '/api', '/assets/', '/assets/gone-abcd1234.js', '/wallpaper.webp'])('leaves %s to whoever serves it', async (url) => {
    expect((await get(url)).status).toBe(404);
  });

  it('leaves an uncompressed request to the ordinary files', async () => {
    expect((await get('/', 'identity')).status).toBe(404);
  });
});
