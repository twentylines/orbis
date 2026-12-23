import { rmSync } from 'node:fs';
import path from 'node:path';
import type { BunPlugin } from 'bun';
import { runtimeDependencies } from './scripts/package-runtime-dependencies';
import { assertNoPrivateBuildPaths } from './scripts/production-artifact-privacy';
import { productionHealthAssets } from './scripts/production-health-assets';

// setupSwagger() is strictly disabled when NODE_ENV === 'production'. Stubbing
// @nestjs/swagger decorators and nestjs-arktype's eager toJsonSchema() calls
// during production bundling removes swagger, lodash, js-yaml, and ~150+ MiB of
// startup schema/JSON-Schema allocations without changing dev OpenAPI generation.
const swaggerStubPath = path.resolve(import.meta.dirname, 'src', 'common', 'production-swagger-stub.ts');
const arktypeStubPath = path.resolve(import.meta.dirname, 'src', 'common', 'production-arktype-stub.ts');
const productionSwaggerStub: BunPlugin = {
  name: 'orbis-production-swagger-stub',
  setup(build) {
    build.onResolve({ filter: /^@nestjs\/swagger$/ }, () => ({
      path: swaggerStubPath,
    }));
    build.onResolve({ filter: /^nestjs-arktype$/ }, () => ({
      path: arktypeStubPath,
    }));
  },
};

const healthAssets = await productionHealthAssets('./dist');
const productionExternals = [
  ...runtimeDependencies,
  'class-validator',
  'class-transformer',
  'cpu-features',
  '@nestjs/typeorm',
  '@nestjs/mongoose',
  '@nestjs/sequelize',
  '@mikro-orm/core',
  '@fastify/static',
  '@nestjs/microservices',
  '@nestjs/websockets',
];

const result = await Bun.build({
  entrypoints: ['./src/main.ts'],
  outdir: './dist',
  format: 'esm',
  target: 'node',
  env: 'disable',
  plugins: [healthAssets.plugin, productionSwaggerStub],
  banner: healthAssets.banner,
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  sourcemap: true,
  minify: {
    keepNames: true,
    whitespace: true,
    identifiers: true,
    syntax: true,
  },
  external: productionExternals,
});

if (!result.success) throw new AggregateError(result.logs, 'Production server build failed');
await assertNoPrivateBuildPaths(result.outputs);
const sourceMaps = result.outputs.filter((output) => output.path.endsWith('.map'));
if (sourceMaps.length !== 1) throw new Error('Production server source map is missing');
for (const sourceMap of sourceMaps) {
  const { sources } = JSON.parse(await sourceMap.text());
  if (!Array.isArray(sources) || sources.length === 0 || sources.some((source) => typeof source !== 'string'))
    throw new Error('Production server source map is invalid');
  if (sources.some((source: string) => /(?:^|\/)@faker-js\/|(?:^|\/)src\/(?:tests|modules\/debug)(?:\/|$)/.test(source)))
    throw new Error('Production server includes development-only modules');
  rmSync(sourceMap.path, { force: true });
}

const orbisCli = await Bun.build({
  entrypoints: ['./src/orbis-cli.ts'],
  outdir: './dist',
  naming: { entry: '[name].mjs' },
  format: 'esm',
  target: 'node',
  env: 'disable',
  banner: '#!/usr/bin/env node',
});
if (!orbisCli.success) throw new AggregateError(orbisCli.logs, 'Orbis CLI build failed');
await assertNoPrivateBuildPaths(orbisCli.outputs);
