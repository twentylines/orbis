import { rmSync } from 'node:fs';
import path from 'node:path';
import type { BunPlugin } from 'bun';
import { deferredModules } from './scripts/deferred-modules';
import { deferredSchemas } from './scripts/deferred-schemas';
import { narrowSource } from './scripts/narrow-source';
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

let hashPatches = 0;
const reuseHashes: BunPlugin = {
  name: 'orbis-arktype-hashes',
  setup(build) {
    build.onLoad({ filter: /\/@ark\/schema\/out\/parse\.js$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const field = '        innerHash,\n';
      if (++hashPatches !== 1 || source.split(field).length !== 2) throw new Error('Unexpected ArkType hash layout');
      return { contents: source.replace(field, '        innerHash: innerHash === hash ? hash : innerHash,\n'), loader: 'js' };
    });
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
  plugins: [healthAssets.plugin, productionSwaggerStub, deferredSchemas, await deferredModules('./dist'), reuseHashes],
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
if (hashPatches !== 1) throw new Error('ArkType hash reuse was not applied');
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

await Bun.write('./dist/main.js', narrowSource(await Bun.file('./dist/main.js').text()));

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

const wallpaper = await Bun.build({
  entrypoints: ['./src/modules/desktop-preferences/wallpaper-jpeg.mjs'],
  outdir: './dist',
  naming: 'wallpaper-jpeg.mjs',
  target: 'node',
  format: 'esm',
  env: 'disable',
  minify: true,
});
if (!wallpaper.success) throw new AggregateError(wallpaper.logs, 'Wallpaper decoder build failed');
await assertNoPrivateBuildPaths(wallpaper.outputs);
