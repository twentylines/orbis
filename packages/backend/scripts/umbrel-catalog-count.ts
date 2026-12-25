import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import type { AppUrn } from '@runtipi/common/types';
import { loadUmbrelPackage } from '../src/modules/app-stores/umbrel-package';
import { DockerComposeBuilder } from '../src/modules/docker/builders/compose.builder';

const usage = 'bun scripts/umbrel-catalog-count.ts <clone of an Umbrel store> [--json file] [--before file] [--compose empty directory]';
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { json: { type: 'string' }, before: { type: 'string' }, compose: { type: 'string' } },
});
const [store] = positionals;
if (!store) throw new Error(usage);
const run = promisify(execFile);
const write = (line: string) => process.stdout.write(`${line}\n`);

async function checkCompose(directory: string, app: Awaited<ReturnType<typeof loadUmbrelPackage>>) {
  if (!app.compose) return;
  const { compatibility, form_fields, port, urn } = app.info;
  const domain = Boolean(compatibility?.requires_auth || compatibility?.requires_https);
  const form = { port, openPort: !domain, exposedLocal: true, enableAuth: Boolean(compatibility?.requires_auth) };
  await fs.promises.mkdir(directory, { recursive: true });
  const file = path.join(directory, 'docker-compose.yml');
  await fs.promises.writeFile(file, new DockerComposeBuilder().getDockerCompose(app.compose, form, urn, '172.30.0.0/24', 'amd64', app.info));
  const environment = {
    APP_DATA_DIR: `/server/app-data/${app.info.id}`,
    ROOT_FOLDER_HOST: '/server',
    TZ: 'UTC',
    APP_PORT: port,
    APP_DOMAIN: 'app.example.lan',
    APP_HOST: 'app.example.lan',
    APP_PROTOCOL: 'https',
    LOCAL_DOMAIN: 'example.lan',
    ...Object.fromEntries(form_fields.map((field) => [field.env_variable, 'x'.repeat(field.min ?? 16)])),
  };
  const env = path.join(directory, 'app.env');
  await fs.promises.writeFile(
    env,
    Object.entries(environment)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(''),
  );
  // Only reads the file. Any warning means that a value would be missing on a server.
  const { stderr } = await run('docker', ['compose', '--project-name', 'check', '--env-file', env, '--file', file, 'config', '--quiet']);
  if (stderr.trim()) throw new Error(stderr.trim());
}

const result: Record<string, string[]> = {};
const invalid: string[] = [];
const ids = (await fs.promises.readdir(store)).filter((id) => fs.existsSync(path.join(store, id, 'umbrel-app.yml'))).sort();
const queue = [...ids];
await Promise.all(
  Array.from({ length: 6 }, async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try {
        const app = await loadUmbrelPackage(path.join(store, id), `${id}:umbrel` as AppUrn, undefined, true);
        result[id] = app.info.compatibility?.reasons ?? [];
        if (values.compose) await checkCompose(path.join(values.compose, id), app).catch((error) => invalid.push(`${id}: ${error.message}`));
      } catch (error) {
        result[id] = [error instanceof Error ? error.message : 'Unreadable package.'];
      }
    }
  }),
);

const kind = (reason: string) =>
  reason.replace(/^(Needs the Umbrel app) .*/, '$1 …').replace(/^Needs [A-Z_]{4,}.* from Umbrel\.$/, 'Needs … from Umbrel.');
const summary = (reasons: Record<string, string[]>) => {
  const rows = Object.entries(reasons).map(([id, list]) => ({ id, kinds: [...new Set(list.map(kind))].sort() }));
  const count = (keys: string[]) => {
    const totals = new Map<string, number>();
    for (const key of keys) totals.set(key, (totals.get(key) ?? 0) + 1);
    return totals;
  };
  return {
    supported: rows.filter(({ kinds }) => !kinds.length).map(({ id }) => id),
    any: count(rows.flatMap(({ kinds }) => kinds)),
    alone: count(rows.flatMap(({ kinds }) => (kinds.length === 1 ? kinds : []))),
    together: count(rows.flatMap(({ kinds }) => (kinds.length > 1 ? [kinds.join(' + ')] : []))),
  };
};
const print = (title: string, reasons: Record<string, string[]>) => {
  const { supported, any, alone, together } = summary(reasons);
  write(`\n${title}: ${supported.length} of ${Object.keys(reasons).length} apps can be installed\n`);
  write('Apps refused for a reason, and only for that reason:');
  for (const [reason, total] of [...any].sort((a, b) => b[1] - a[1]))
    write(`${String(total).padStart(5)} ${String(alone.get(reason) ?? 0).padStart(4)}  ${reason}`);
  write('\nMost common combinations:');
  for (const [reason, total] of [...together].sort((a, b) => b[1] - a[1]).slice(0, 15)) write(`${String(total).padStart(5)}  ${reason}`);
  return supported;
};

const before = values.before && (JSON.parse(await fs.promises.readFile(values.before, 'utf8')) as Record<string, string[]>);
const previous = before ? print('Before', before) : undefined;
const supported = print(previous ? 'After' : 'Now', result);
if (previous) {
  write(`\nNew: ${supported.filter((id) => !previous.includes(id)).join(' ')}`);
  for (const id of previous.filter((name) => !supported.includes(name))) write(`No longer: ${id} (${result[id]?.join(' ')})`);
}
if (values.compose) write(`\nDocker Compose accepts ${supported.length - invalid.length} of ${supported.length} files.\n${invalid.join('\n')}`);
if (values.json) await fs.promises.writeFile(values.json, `${JSON.stringify(result, null, 2)}\n`);
if (invalid.length) process.exitCode = 1;
