import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const list = (name: string) =>
  readFileSync(`${import.meta.dir}/${name}.css`, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('@import'))
    .map((line) => path.resolve(import.meta.dir, /^@import "(.+)";$/.exec(line)?.[1] ?? line));

test('every linked style exists and arrives in one sheet only', () => {
  const all = ['core', 'shell', 'controls'].flatMap(list);
  expect(all.filter((file) => !existsSync(file))).toEqual([]);
  expect(new Set(all).size).toBe(all.length);
});
