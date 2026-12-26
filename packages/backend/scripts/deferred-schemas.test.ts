import { spawnSync } from 'node:child_process';
import { relative, resolve } from 'node:path';
import { expect, it } from 'bun:test';
import { type } from 'arktype';
import { dependencies } from '../package.json';
import { deferredSchema } from '../src/common/deferred-schema';
import { deferredSchemas, deferSchemas } from './deferred-schemas';

it('defers only top-level ArkType schema builders, not defaults, parsing or validation', () => {
  const source = `import { type } from 'arktype';
const id = type('number.integer').narrow(value => value > 0);
export const schema = type({ id }).onUndeclaredKey('reject');
const option = type('string').optional();
const result = type('string').assert('text');
const check = () => type('number');
`;
  const result = deferSchemas('schemas.ts', source);
  expect(result).toContain("__orbisSchema(() => type('number.integer').narrow(value => value > 0))");
  expect(result).toContain("__orbisSchema(() => type({ id }).onUndeclaredKey('reject'))");
  expect(result?.match(/__orbisSchema\(/g)).toHaveLength(2);
  expect(deferSchemas('other.ts', source.replace('arktype', 'other'))).toBeUndefined();
});

it('builds once on first use and keeps nested validation, defaults, morphs and errors', () => {
  let builds = 0;
  const id = deferredSchema(() => {
    builds++;
    return type('string.integer.parse').to('number > 0');
  });
  const row = deferredSchema(() => type({ id, enabled: type('boolean').default(true) }).onUndeclaredKey('reject'));
  expect(builds).toBe(0);
  expect(row({ id: '2' })).toEqual({ id: 2, enabled: true });
  expect(row.allows({ id: '3' })).toBe(true);
  expect(row({ id: '0' })).toBeInstanceOf(type.errors);
  expect(() => row.assert({ id: '3', unknown: 1 })).toThrow();
  expect(row.array().assert([{ id: '4' }])).toEqual([{ id: 4, enabled: true }]);
  expect(row.in.allows({ id: '4' })).toBe(true);
  expect(row.out.allows({ id: 4, enabled: true })).toBe(true);
  expect(builds).toBe(1);
});

it('bundles the real Compose validators together without changing legacy conversion or rejected inputs', async () => {
  const result = await Bun.build({
    entrypoints: [require.resolve('@runtipi/common/schemas/utils/convert-legacy-schema')],
    plugins: [deferredSchemas],
    target: 'node',
    minify: true,
  });
  const bundle = await result.outputs[0]?.text();
  if (!bundle) throw new Error('Missing Compose bundle');
  const { convertLegacyToYaml } = await import(`data:text/javascript;base64,${Buffer.from(bundle).toString('base64')}`);
  const service = { name: 'app', image: 'example', isMain: true };
  const converted = convertLegacyToYaml({ schemaVersion: 2, services: [service] });
  expect(converted.services.app.image).toBe('example');
  expect(convertLegacyToYaml({ services: [service] })).toEqual(converted);
  expect(() => convertLegacyToYaml({ schemaVersion: 2, services: [{ name: 'missing' }] })).toThrow();
});

const packages = resolve(import.meta.dirname, '../..');
const probe = resolve(import.meta.dirname, 'schema-probe.ts');
type Sources = Map<string, { direct: string; deferred: string }>;

async function inventory() {
  const modules: Sources = new Map();
  const keys: string[] = [];
  for (const directory of ['backend/src', 'common/dist']) {
    for (const path of new Bun.Glob('**/*.{ts,js}').scanSync({ cwd: resolve(packages, directory), absolute: true })) {
      if (path.endsWith('.d.ts') || path.endsWith('.test.ts')) continue;
      const direct = await Bun.file(path).text();
      const names: string[] = [];
      const deferred = deferSchemas(path, direct, (name) => names.push(name));
      if (!deferred) continue;
      const registrations = names
        .map((name) => {
          const key = `${relative(packages, path)}#${name}`;
          keys.push(key);
          return `__orbisSchemas.set(${JSON.stringify(key)}, ${name});`;
        })
        .join('\n');
      modules.set(path, { direct: `${direct}\n${registrations}`, deferred: `${deferred}\n${registrations}` });
    }
    expect(keys.some((key) => key.startsWith(directory))).toBe(true);
  }
  return { modules, keys: keys.sort() };
}

async function schemaBundle(modules: Sources, mode: 'direct' | 'deferred') {
  const imports = [...modules.keys()]
    .sort()
    .map((path) => `import ${JSON.stringify(path)};`)
    .join('\n');
  const result = await Bun.build({
    entrypoints: [probe],
    target: 'node',
    format: 'esm',
    env: 'disable',
    external: Object.keys(dependencies).filter((name) => !['@runtipi/common', '@nestjs/swagger', 'nestjs-arktype', 'arktype'].includes(name)),
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    banner: 'const __orbisSchemas = new Map();',
    plugins: [
      {
        name: 'schema-inventory',
        setup(build) {
          build.onResolve({ filter: /^@nestjs\/swagger$/ }, () => ({ path: resolve(packages, 'backend/src/common/production-swagger-stub.ts') }));
          build.onResolve({ filter: /^nestjs-arktype$/ }, () => ({ path: resolve(packages, 'backend/src/common/production-arktype-stub.ts') }));
          build.onLoad({ filter: /schema-probe\.ts$/ }, async () => ({
            contents: `import '../src/common/arktype-runtime-config';\n${imports}\n${await Bun.file(probe).text()}`,
            loader: 'ts',
          }));
          build.onLoad({ filter: /\/packages\/(backend\/src|common\/dist)\/.*\.[jt]s$/ }, ({ path }) => {
            const contents = modules.get(path)?.[mode];
            if (contents) return { contents, loader: path.endsWith('.ts') ? 'ts' : 'js' };
          });
        },
      },
      deferredSchemas,
    ],
  });
  if (!result.success || !result.outputs[0]) throw new AggregateError(result.logs, 'Could not bundle schema inventory');
  return result.outputs[0].text();
}

function runProbe(runtime: string, input: string, keys: string[]) {
  const result = spawnSync(runtime, runtime === 'node' ? ['--input-type=module'] : ['-'], {
    cwd: resolve(packages, 'backend'),
    input,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60000,
  });
  expect(result.status, result.stderr).toBe(0);
  const parsed: Record<string, unknown> = JSON.parse(result.stdout);
  expect(Object.keys(parsed).sort()).toEqual(keys);
  return parsed;
}

it('checks every deferred schema against its eager definition in Node and Bun', async () => {
  const { modules, keys } = await inventory();
  const direct = await schemaBundle(modules, 'direct');
  const deferred = await schemaBundle(modules, 'deferred');
  for (const runtime of ['node', process.execPath]) {
    const expected = runProbe(runtime, direct, keys);
    const actual = runProbe(runtime, deferred, keys);
    for (const key of keys) expect(actual[key], `${runtime} ${key}`).toEqual(expected[key]);
  }
}, 180000);
