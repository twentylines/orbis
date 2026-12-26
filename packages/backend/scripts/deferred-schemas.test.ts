import { expect, it } from 'bun:test';
import { type } from 'arktype';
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
