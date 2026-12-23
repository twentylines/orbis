import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as sync from '@/common/sync-directory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeRuntipiLeftovers, undoRuntipiRestore } from '../runtipi-recovery';

vi.mock('@/common/sync-directory', async (original) => {
  const actual = await original<typeof sync>();
  return { ...actual, syncDirectory: vi.fn(actual.syncDirectory) };
});

const names = ['app-data', 'apps', 'user-config'];

describe('Runtipi restore taken over in the middle', () => {
  let root: string;
  let destinations: string[];
  let directories: { destination: string; staged: string; original: string; destinationExisted: boolean }[];

  const write = async (directory: string, content: string) => {
    await fs.promises.mkdir(directory, { recursive: true });
    await fs.promises.writeFile(path.join(directory, 'file'), content);
  };
  const read = (directory: string) => fs.promises.readFile(path.join(directory, 'file'), 'utf8').catch(() => null);
  const files = async () =>
    Promise.all(directories.map(async ({ destination, staged, original }) => [await read(destination), await read(staged), await read(original)]));

  beforeEach(async () => {
    root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(tmpdir(), 'orbis-runtipi-recovery-')));
    destinations = names.map((name) => path.join(root, name, 'demo'));
    directories = destinations.map((destination, index) => {
      const staged = path.join(path.dirname(destination), `.demo.restore-Ab3dE${index}`);
      return { destination, staged, original: `${staged}.previous`, destinationExisted: true };
    });
    for (const { destination, original, staged } of directories) {
      await write(original, 'before');
      await write(index(destination) === 2 ? staged : destination, 'restored');
    }
    vi.mocked(sync.syncDirectory).mockClear();
  });
  const index = (destination: string) => destinations.indexOf(destination);

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  // destinationExisted, destination, staged, original -> what is in the destination afterwards, or undefined if nobody can know.
  const matrix: [boolean, boolean, boolean, boolean, string | null | undefined][] = [
    [true, false, false, false, undefined],
    [true, true, false, false, 'destination'],
    [true, false, true, false, undefined],
    [true, true, true, false, 'destination'],
    [true, false, false, true, 'original'],
    [true, true, false, true, 'original'],
    [true, false, true, true, 'original'],
    [true, true, true, true, undefined],
    [false, false, false, false, null],
    [false, true, false, false, null],
    [false, false, true, false, null],
    [false, true, true, false, 'destination'],
    [false, false, false, true, undefined],
    [false, true, false, true, undefined],
    [false, false, true, true, undefined],
    [false, true, true, true, undefined],
  ];
  it.each(matrix)('existed %s, destination %s, staged %s, original %s: %s', async (existed, destination, staged, original, expected) => {
    const [first] = directories;
    if (!first) throw new Error('Missing directory');
    first.destinationExisted = existed;
    for (const [name, present] of Object.entries({ destination, staged, original }) as ['destination' | 'staged' | 'original', boolean][]) {
      await fs.promises.rm(first[name], { recursive: true, force: true });
      if (present) await write(first[name], name);
    }
    const before = await files();
    const undo = undoRuntipiRestore({ phase: 'prepared', directories }, destinations);
    if (expected === undefined) {
      await expect(undo).rejects.toThrow(`${first.destination}, ${first.staged}, ${first.original}`);
      expect(await files()).toEqual(before);
      return;
    }
    await undo;
    expect((await files()).map(([content]) => content)).toEqual([expected, 'before', 'before']);
    const kept = (await files()).flat();
    for (const content of before.flat()) if (content) expect(kept).toContain(content);
  });

  it.each([1, 2, 3, 4, 5])('ends the same after a stop at rename %s, and is durable before anybody forgets the journal', async (stop) => {
    const rename = fs.promises.rename.bind(fs.promises);
    let count = 0;
    const failure = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      if (++count === stop) throw new Error('Power lost');
      await rename(source, target);
    });
    await expect(undoRuntipiRestore({ phase: 'prepared', directories }, destinations)).rejects.toThrow('Power lost');
    failure.mockRestore();
    await undoRuntipiRestore({ phase: 'prepared', directories }, destinations);
    expect(await files()).toEqual(directories.map(() => ['before', 'restored', null]));
    for (const destination of destinations) expect(sync.syncDirectory).toHaveBeenCalledWith(path.dirname(destination));
  });

  it.each(['committed', 'recovered'] as const)('keeps the last copy when a %s restore has no directory in use', async (phase) => {
    const [first] = directories;
    if (!first) throw new Error('Missing directory');
    const leftover = phase === 'committed' ? first.original : first.staged;
    await write(leftover, 'last copy');
    await fs.promises.rm(first.destination, { recursive: true });
    await expect(removeRuntipiLeftovers({ phase, directories }, destinations)).rejects.toThrow('is missing');
    expect(await read(leftover)).toBe('last copy');
  });
});
