import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, expect, it } from 'vitest';

let folder: string;
beforeEach(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-logs-'));
});
afterEach(() => fs.rm(folder, { recursive: true, force: true }));
const read = (name: string) => fs.readFile(path.join(folder, name), 'utf-8');

it('keeps the last 10,000 older lines and everything the last run wrote', async () => {
  const older = Array.from({ length: 12_000 }, (_, line) => `old ${line}`);
  await fs.writeFile(path.join(folder, 'app.log.history'), `${older.join('\n')}\n`);
  await fs.writeFile(path.join(folder, 'app.log'), 'new 1\nnew 2\n');
  await new LoggerService('test', folder, 'info').flush();
  const lines = (await read('app.log.history')).split('\n');
  expect(lines).toHaveLength(10_003);
  expect([lines[0], ...lines.slice(-4)]).toEqual(['old 2000', 'old 11999', 'new 1', 'new 2', '']);
  expect(await read('app.log')).not.toContain('new 1');
});

it('leaves the history alone when nothing was written', async () => {
  await fs.writeFile(path.join(folder, 'error.log'), '');
  await fs.writeFile(path.join(folder, 'error.log.history'), 'old\n');
  const before = await fs.stat(path.join(folder, 'error.log.history'));
  await new LoggerService('test', folder, 'info').flush();
  const after = await fs.stat(path.join(folder, 'error.log.history'));
  expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
});
