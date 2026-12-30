import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { it, expect, vi } from 'vitest';
import { Attachments, byteRange } from '../assistant-attachments';

it('bounds single ranges including open ends and suffixes', () => {
  expect(byteRange('bytes=4-99', 10)).toEqual({ start: 4, end: 9 });
  expect(byteRange('bytes=-2', 10)).toEqual({ start: 8, end: 9 });
  expect(byteRange('bytes=0-', 10)).toEqual({ start: 0, end: 9 });
  for (const range of ['bytes=10-', 'bytes=-0', 'bytes=9-0', 'bytes=0-1,4-5', 'bytes=-']) expect(byteRange(range, 10)).toBeUndefined();
});
it('keeps claims exclusive, ties tickets to their session and cleans up abandoned files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'files-'));
  const files = new Attachments(() => root);
  const origin = 'https://example.test';
  const data = () => Readable.from([Buffer.from('sample')]);
  try {
    const { id, kind } = await files.store(1, 'photo.png', data());
    expect(kind).toBe('text');
    await expect(files.claim(2, 'a', [id])).rejects.toThrow();
    const claims = await Promise.allSettled(['a', 'b'].map((c) => files.claim(1, c, [id])));
    expect(claims.map((c) => c.status)).toEqual(['fulfilled', 'rejected']);
    await expect(files.discard(1, id)).rejects.toThrow();
    const url = files.link(1, id, origin, { session: 's', proof: 'proof' });
    const ticket = new URL(url, origin).searchParams.get('ticket');
    const get = (proof = 'proof', valid = true) => files.redeem(id, origin, ticket, proof, () => valid);
    expect(await get()).toBe(1);
    await expect(get('other')).rejects.toThrow();
    await expect(get('proof', false)).rejects.toThrow();
    const abandoned = await files.store(1, 'file', data());
    const download = await files.store(1, 'file', data(), { id: randomUUID(), signal: AbortSignal.timeout(5000) });
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 86400001);
    await files.clean();
    await expect(get()).rejects.toThrow();
    await expect(files.find(1, abandoned.id)).rejects.toThrow();
    expect(await files.find(1, download.id)).toBeDefined();
    vi.mocked(Date.now).mockReturnValue(now + 8 * 86400000);
    await files.clean();
    expect(await fs.readdir(path.join(root, 'state/assistant/files'))).toEqual(expect.arrayContaining([id]));
    await files.clean('a');
    expect(await fs.readdir(path.join(root, 'state/assistant/files'))).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true });
  }
});
