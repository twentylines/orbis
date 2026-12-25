import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { partInfo } from '@runtipi/common/schemas/theme/registry';
import { expect, it } from 'vitest';

const source = path.resolve(import.meta.dirname, '../..');
const files = readdirSync(source, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.tsx') && !file.endsWith('.test.tsx'));
const written = files.flatMap((file) => {
  const text = readFileSync(path.join(source, file), 'utf8');
  return [...text.matchAll(/[\s{(]part(?:=|: ?)(?:\{?\s*)(["'`])([a-z][a-z. -]*)\1/g)].flatMap(([, , names = '']) =>
    names
      .trim()
      .split(/\s+/)
      .map((name) => ({ file, name })),
  );
});

it('only uses part names of the contract', () => {
  expect(written.filter(({ name }) => !partInfo(name)).map(({ file, name }) => `${file}: ${name}`)).toEqual([]);
});
