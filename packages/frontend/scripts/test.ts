const specs = new Bun.Glob('src/**/*.test.{ts,tsx}');
const bun: string[] = [];
const vitest: string[] = [];

for await (const file of specs.scan()) {
  const source = await Bun.file(file).text();
  if (/\bfrom\s*['"]bun:test['"]/.test(source)) bun.push(file);
  else if (/\bfrom\s*['"]vitest['"]/.test(source)) vitest.push(file);
  else throw new Error(`No test runner identified for ${file}`);
}

if (!bun.length || !vitest.length) throw new Error('The frontend test suite is incomplete.');

for (const command of [
  [process.execPath, 'test', ...bun.sort()],
  ['vitest', 'run', ...vitest.sort()],
]) {
  const result = Bun.spawn(command, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
  const status = await result.exited;
  if (status !== 0) process.exit(status);
}
