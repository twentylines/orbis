import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { overwriteFile, replaceFile } from '../replace-file';

let directory: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-replace-'));
});
afterEach(() => fs.rm(directory, { recursive: true, force: true }));

it.each(['short', `${'a longer value '.repeat(500)}`])('keeps the same file and leaves exactly the new text', async (text) => {
  const file = path.join(directory, 'one');
  await fs.writeFile(file, 'x'.repeat(300), { mode: 0o640 });
  const before = await fs.stat(file);
  await overwriteFile(file, text);
  const after = await fs.stat(file);
  expect(await fs.readFile(file, 'utf8')).toBe(text);
  expect([after.ino, after.mode]).toEqual([before.ino, before.mode]);
});

it('swaps a file, keeps its mode and leaves nothing beside it', async () => {
  const file = path.join(directory, 'two');
  await fs.writeFile(file, 'old');
  await fs.chmod(file, 0o664);
  await replaceFile(file, 'new');
  expect(await fs.readFile(file, 'utf8')).toBe('new');
  expect((await fs.stat(file)).mode & 0o777).toBe(0o664);
  expect(await fs.readdir(directory)).toEqual(['two']);
});
