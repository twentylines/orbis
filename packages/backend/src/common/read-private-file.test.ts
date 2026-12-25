import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { absent, isPrivateDirectory, readPrivateFile } from './read-private-file';

let directory: string;
let file: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-private-file-'));
  file = path.join(directory, 'state.json');
  await fs.writeFile(file, 'content', { mode: 0o600 });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});
const fail = () => new Error('refused');
const read = (options = {}) => readPrivateFile(file, { maximum: 7, fail, ...options });

/** Runs a change once the file is open and its first state is known. */
function whileReading(change: () => Promise<unknown>) {
  const open = fs.open;
  vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    const original = handle.read.bind(handle);
    let changed = false;
    handle.read = (async (...values: Parameters<typeof original>) => {
      if (!changed) {
        changed = true;
        await change();
      }
      return original(...values);
    }) as typeof handle.read;
    return handle;
  });
}

it('reads the whole file and what it is', async () => {
  const { bytes, info } = await read({ exact: true });
  expect(bytes.toString()).toBe('content');
  expect(info.size).toBe(7n);
});

it.each<[string, () => Promise<unknown>, object?]>([
  ['a longer file', () => fs.appendFile(file, '!')],
  ['a file others may read', () => fs.chmod(file, 0o640)],
  ['a file others may write', () => fs.chmod(file, 0o620), { forbidden: 0o022 }],
  ['a second name for the file', () => fs.link(file, path.join(directory, 'other'))],
  ['a directory', () => fs.rm(file).then(() => fs.mkdir(file, { mode: 0o700 }))],
  ['a link', () => fs.rename(file, `${file}.real`).then(() => fs.symlink(`${file}.real`, file))],
  ['a file of another account', async () => vi.spyOn(process, 'geteuid').mockReturnValue(4_000_000)],
])('refuses %s', async (_, prepare, options) => {
  await prepare();
  await expect(read(options)).rejects.toThrow('refused');
});

it('removes the temporary name that a cut left behind, and no other', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const temporary = `${file}.${id}.tmp`;
  await fs.link(file, temporary);
  await fs.writeFile(`${file}.${id.replace('1', '2')}.tmp`, 'other');
  expect((await read({ exact: true })).bytes.toString()).toBe('content');
  expect((await fs.readdir(directory)).sort()).toEqual(['state.json', `state.json.${id.replace('1', '2')}.tmp`]);
  await fs.link(file, `${file}.mine.tmp`);
  await expect(read()).rejects.toThrow('refused');
  expect(await fs.readdir(directory)).toContain('state.json.mine.tmp');
});

it('reads what a caller allows', async () => {
  await fs.chmod(file, 0o644);
  vi.spyOn(process, 'geteuid').mockReturnValue(4_000_000);
  expect((await read({ forbidden: 0o022, foreign: true })).bytes.toString()).toBe('content');
});

it('refuses a file that changes while it is read', async () => {
  whileReading(() => fs.writeFile(file, 'changed'));
  await expect(read()).rejects.toThrow('refused');
  whileReading(() => fs.truncate(file, 2));
  await expect(read()).rejects.toThrow('refused');
});

it('returns the opened file when another takes its name, unless the name has to stay', async () => {
  const replace = async () => {
    await fs.writeFile(`${file}.next`, 'another', { mode: 0o600 });
    await fs.rename(`${file}.next`, file);
  };
  whileReading(replace);
  expect((await read()).bytes.toString()).toBe('content');
  whileReading(replace);
  await expect(read({ exact: true })).rejects.toThrow('refused');
});

it('tells a missing file from an unreadable one', async () => {
  file = path.join(directory, 'missing');
  expect(await read().catch(absent)).toBeNull();
  await fs.mkdir(file, { mode: 0o700 });
  await expect(read().catch(absent)).rejects.toThrow('refused');
});

it('accepts only an own directory closed to others', async () => {
  expect(isPrivateDirectory(await fs.lstat(directory))).toBe(true);
  expect(isPrivateDirectory(await fs.lstat(file))).toBe(false);
  await fs.symlink(directory, path.join(directory, 'link'));
  expect(isPrivateDirectory(await fs.lstat(path.join(directory, 'link')))).toBe(false);
  await fs.chmod(directory, 0o750);
  expect(isPrivateDirectory(await fs.lstat(directory))).toBe(false);
});
