import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { syncExactDirectory } from './sync-directory';
import { allowExisting, writePrivateFile } from './write-private-file';

let directory: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-private-file-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

it('replaces the whole file for its owner only', async () => {
  const file = path.join(directory, 'state.json');
  await fs.writeFile(file, 'an older and longer text', { mode: 0o644 });
  await writePrivateFile(file, 'new');
  expect(await fs.readFile(file, 'utf8')).toBe('new');
  expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  expect(await fs.readdir(directory)).toEqual(['state.json']);
});

it('keeps the previous file and leaves nothing behind when replacing fails', async () => {
  const file = path.join(directory, 'state.json');
  await writePrivateFile(file, 'previous');
  vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('no space'));
  await expect(writePrivateFile(file, 'next')).rejects.toThrow('no space');
  expect(await fs.readFile(file, 'utf8')).toBe('previous');
  expect(await fs.readdir(directory)).toEqual(['state.json']);
});

it('refuses a link in place of a private directory', async () => {
  await fs.mkdir(path.join(directory, 'real'));
  await fs.symlink(path.join(directory, 'real'), path.join(directory, 'link'));
  await syncExactDirectory(path.join(directory, 'real'));
  await expect(syncExactDirectory(path.join(directory, 'link'))).rejects.toThrow();
});

it('gives the file the wanted access and tells when it has its name', async () => {
  const file = path.join(directory, 'app.env');
  const renamed = vi.fn(async () => undefined);
  await writePrivateFile(file, Buffer.from('A=1'), { mode: 0o664, gid: process.getgid?.(), renamed });
  expect((await fs.stat(file)).mode & 0o777).toBe(0o664);
  expect(renamed).toHaveBeenCalledOnce();
});

it('keeps an existing file when it may not be replaced', async () => {
  const file = path.join(directory, 'state.json');
  await writePrivateFile(file, 'previous', { exclusive: true });
  await expect(writePrivateFile(file, 'next', { exclusive: true })).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await fs.readFile(file, 'utf8')).toBe('previous');
  expect(await fs.readdir(directory)).toEqual(['state.json']);
});

it('accepts only that a directory is already there', async () => {
  await fs.mkdir(directory).catch(allowExisting);
  await expect(fs.mkdir(path.join(directory, 'missing', 'child')).catch(allowExisting)).rejects.toMatchObject({ code: 'ENOENT' });
});
