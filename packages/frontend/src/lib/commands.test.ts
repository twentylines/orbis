import { expect, test } from 'bun:test';

test('every command the interface tells people to run exists', async () => {
  const help = await Bun.file(new URL('../../../../native/src/cli.rs', import.meta.url)).text();
  const known = new Set([...help.matchAll(/^ {2}orbis ?([a-z-]*)/gm)].map(([, name]) => name));
  expect(known.size).toBeGreaterThan(10);
  const told: string[] = [];
  for (const folder of ['../', '../../recovery/'].map((path) => new URL(path, import.meta.url).pathname))
    for await (const file of new Bun.Glob('**/*.{ts,tsx,html}').scan(folder)) {
      if (/\.(test|fixture)\./.test(file)) continue;
      const source = await Bun.file(folder + file).text();
      for (const [, name = ''] of source.matchAll(/(?:<code>|\brun )orbis(?: ([a-z-]+))?(?=<\/code>|\W)/g)) told.push(name);
    }
  expect(told.length).toBeGreaterThan(5);
  expect(told.filter((name) => !known.has(name))).toEqual([]);
});
