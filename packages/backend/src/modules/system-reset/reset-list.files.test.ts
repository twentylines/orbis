import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import files from './reset-files.json';

const edited = ['auth', 'automatic-updates', 'cluster-sync', 'cluster.json', 'orbis-reset', 'settings.json'];
const kept = [
  'account-security',
  'accounts-replaced',
  'app-changes',
  'app-hold.json',
  'app-restores',
  'app-volume-invocations',
  'apps',
  'backup-staging-cleanup',
  'cluster-app-requests.json',
  'cluster-shared-apps.json',
  'installations',
  'orbis-app-jobs',
  'orbis-app-migrations',
  'orbis-docker-apps',
  'orbis-host-history',
  'orbis-install-requests',
  'orbis-metrics',
  'orbis-tasks',
  'orbis-update-policy',
  'power.json',
  'private-apps.json',
  'restored-apps.json',
  'secure-access',
  'seed',
  'tailscale-install.sh',
  'time-machine',
  'window-ports.json',
];

const repository = path.resolve(import.meta.dirname, '../../../../..');

function* sources(folder: string, ending: RegExp) {
  for (const name of fs.readdirSync(path.join(repository, folder), { recursive: true, encoding: 'utf8' }))
    if (ending.test(name) && !/\.test\.ts$|fixture|^(fake|whole)\.rs$/.test(name))
      yield fs.readFileSync(path.join(repository, folder, name), 'utf8').split(/^(?:pub\S* )?mod tests/m)[0] ?? '';
}

function used() {
  const names = new Set<string>();
  for (const text of sources('packages/backend/src', /\.ts$/))
    for (const [, name] of text.matchAll(/(?:join|resolve)\([^;]*?'state',\s*'([\w.-]+)'/g)) names.add(name as string);
  for (const text of sources('native/src', /\.rs$/)) for (const [, name] of text.matchAll(/"state\/([\w.-]+)/g)) names.add(name as string);
  return names;
}

it('decides for everything in the state folder whether a reset removes, changes or keeps it', () => {
  const removed = [...files.always, ...files.perAccount, ...files.withAccounts].map((name) => name.split('/')[0]);
  const decided = new Set([...removed, ...edited, ...kept]);
  const names = used();
  expect(names).toContain('desktop');
  expect(names).toContain('private-apps.json');
  expect(
    [...names].filter((name) => !decided.has(name)),
    'Add it to reset-files.json if a reset has to remove it, or to one of the lists in this test',
  ).toEqual([]);
});
