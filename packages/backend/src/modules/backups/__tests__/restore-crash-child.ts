import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { RestoreTransaction } from '../restore-transaction';

const [root, boundary] = process.argv.slice(2);
if (!root || !boundary || path.dirname(root) !== path.resolve(tmpdir()) || !/^orbis-restore-transaction-[A-Za-z0-9]+$/.test(path.basename(root)))
  throw new Error('Invalid isolated crash fixture');
const groups = ['app-data', 'app', 'user-config'] as const;
const locations = Object.fromEntries(groups.map((name) => [name, path.join(root, 'live', name, 'store', 'demo')])) as Record<
  (typeof groups)[number],
  string
>;
const logger = { info: () => undefined, debug: () => undefined, error: () => undefined, warn: () => undefined } as unknown as LoggerService;
const stopAtCheckpoint = async () => {
  process.stdout.write('CHECKPOINT\n');
  await new Promise(() => setInterval(() => undefined, 1000));
};
const rename = fs.promises.rename.bind(fs.promises);
fs.promises.rename = async (source, destination) => {
  await rename(source, destination);
  for (const name of groups) {
    if ((boundary === `old-${name}` && String(source) === locations[name]) || (boundary === `new-${name}` && String(destination) === locations[name]))
      await stopAtCheckpoint();
  }
};
const remove = fs.promises.rm.bind(fs.promises);
fs.promises.rm = async (file, options) => {
  const journalPath = path.join(root, 'data', 'state', 'app-restores', 'demo:store', 'journal.json');
  if (boundary === 'committed' && String(file).endsWith('.tmp')) {
    const journal = JSON.parse(await fs.promises.readFile(journalPath, 'utf8')) as { phase: string };
    if (journal.phase === 'committed') await stopAtCheckpoint();
  }
  await remove(file, options);
  if (boundary === 'cleanup' && path.basename(String(file)).includes('.orbis-restore-')) await stopAtCheckpoint();
};
const filesystem = new FilesystemService(logger);
const safePath = filesystem.getSafeFilePath.bind(filesystem);
filesystem.getSafeFilePath = (file) => (path.resolve(file).startsWith(root + path.sep) ? path.resolve(file) : safePath(file));
const transaction = new RestoreTransaction(
  filesystem,
  logger,
  () => path.join(root, 'data', 'state', 'app-restores'),
  () => locations,
);
await transaction.replace(createAppUrn('demo', 'store'), async (directory) => {
  if (boundary === 'extracting') {
    await fs.promises.writeFile(path.join(directory, 'partial'), 'unfinished extraction');
    await stopAtCheckpoint();
  }
  for (const name of groups) await fs.promises.cp(path.join(root, 'source', name), path.join(directory, name), { recursive: true });
  return Object.fromEntries(groups.map((name) => [name, path.join(directory, name)])) as typeof locations;
});
throw new Error('Crash boundary was not reached');
