import type { BunPlugin } from 'bun';
import { assertNoPrivateBuildPaths } from './production-artifact-privacy';

const modules = [
  { entry: './webauthn.ts', filter: /^@simplewebauthn\/server(?:\/helpers)?$/, file: 'webauthn.cjs' },
  { entry: 'web-push', filter: /^web-push$/, file: 'web-push.cjs' },
  { entry: 'psl', filter: /^psl$/, file: 'psl.cjs' },
];

export async function deferredModules(outdir: string): Promise<BunPlugin> {
  for (const { entry, file } of modules) {
    const result = await Bun.build({
      entrypoints: [require.resolve(entry)],
      outdir,
      naming: file,
      target: 'node',
      format: 'cjs',
      minify: { identifiers: true, syntax: true, whitespace: true, keepNames: true },
      env: 'disable',
    });
    if (!result.success) throw new AggregateError(result.logs, `Failed to bundle ${entry}`);
    await assertNoPrivateBuildPaths(result.outputs);
  }
  return {
    name: 'orbis-deferred-modules',
    setup(build) {
      for (const { filter, file } of modules) build.onResolve({ filter }, () => ({ path: `./${file}`, external: true }));
    },
  };
}
