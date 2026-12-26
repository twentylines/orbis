import { readFileSync } from 'node:fs';
import path from 'node:path';
import { reactRouter } from '@react-router/dev/vite';
import { defineConfig, type Plugin, type Rollup } from 'vite';
import tsconfigPaths from 'vite-tsconfig-paths';

const alias = {
  '@': path.resolve(__dirname, './src'),
};
if (process.env.NODE_ENV === 'production') {
  // @ts-expect-error
  alias['react-dom/server'] = 'react-dom/server.node';
}

const styles = path.resolve(__dirname, 'src/styles');
/** These arrive in the files that link them, always in the same order, and never again with a part that loads later. */
const linkedStyles = new Set(
  ['core', 'shell', 'controls'].flatMap((name) =>
    [...readFileSync(`${styles}/${name}.css`, 'utf8').matchAll(/^@import "(.+)";$/gm)].map(([, file = '']) => path.resolve(styles, file)),
  ),
);
const linkedElsewhere = '\0orbis-linked-styles';
const leaveOutLinkedStyles: Plugin = {
  name: 'orbis-linked-styles',
  enforce: 'pre',
  async resolveId(source, importer, options) {
    if (!importer || !source.endsWith('.css')) return;
    const found = await this.resolve(source, importer, { ...options, skipSelf: true });
    return found && linkedStyles.has(found.id) ? linkedElsewhere : found;
  },
  load: (id) => (id === linkedElsewhere ? '' : undefined),
};

let groups: { core: Set<string>; signedOut: Set<string>; shell: Set<string> } | undefined;

/**
 * What every page needs arrives in a few files instead of forty. A group holds everything that its modules import, so that
 * none can wait for a page, and a signed-out page never fetches what only a signed-in page needs.
 */
function firstLoad(id: string, { getModuleIds, getModuleInfo }: Rollup.ManualChunkMeta) {
  const reach = (start: Iterable<string>) => {
    const found = new Set(start);
    for (const module of found) for (const next of getModuleInfo(module)?.importedIds ?? []) found.add(next);
    return found;
  };
  const from = (...names: string[]) => {
    const files = names.map((name) => path.resolve(__dirname, 'src', name));
    const found = [...getModuleIds()].filter((module) => files.includes(module.replace(/\?.*$/, '')));
    if (found.length < names.length) throw new Error(`The build does not contain all of ${names.join(', ')}.`);
    return reach(found);
  };
  if (!groups) {
    const core = from('root.tsx');
    const signedOut = from('components/routes/unauthenticated-route.tsx', 'modules/auth/pages/login-page.tsx');
    const later = [...core, ...signedOut].flatMap((module) => getModuleInfo(module)?.dynamicallyImportedIds ?? []);
    groups = {
      core,
      signedOut: new Set([...signedOut, ...reach(later)]),
      shell: from('components/routes/authenticated-route.tsx'),
    };
  }
  const { core, signedOut, shell } = groups;
  if ((core.has(id) || shell.has(id)) && id.endsWith('.css'))
    throw new Error(`${id} belongs into src/styles/core.css, shell.css or controls.css, which fix the order of the first styles.`);
  if (core.has(id) || (signedOut.has(id) && shell.has(id))) return 'orbis-core';
  return shell.has(id) ? 'orbis-shell' : undefined;
}

// https://vitejs.dev/config/
export default defineConfig(({ isSsrBuild }) => ({
  plugins: [leaveOutLinkedStyles, reactRouter(), tsconfigPaths()],
  resolve: {
    alias,
  },
  server: {
    host: '127.0.0.1',
    port: 8080,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
    allowedHosts: true,
  },
  build: {
    sourcemap: false,
    rollupOptions: isSsrBuild
      ? undefined
      : {
          output: {
            experimentalMinChunkSize: 30000,
            // Keep ArkType and its runtime config isolated so routes without schemas never download or initialize it.
            manualChunks: (id, graph) => {
              if (
                id === path.resolve(__dirname, './src/lib/validation-runtime.ts') ||
                /[\\/]node_modules[\\/](?:\.bun[\\/][^\\/]+[\\/]node_modules[\\/])?(?:arktype|@ark[\\/]|arkregex)[\\/]/.test(id)
              ) {
                return 'arktype-runtime';
              }
              // Merging small chunks would otherwise move these into the first load.
              const [, shared] = /[\\/]node_modules[\\/]@(floating-ui(?=[\\/](?:core|dom|utils)[\\/])|simplewebauthn)[\\/]/.exec(id) ?? [];
              return shared ?? firstLoad(id, graph);
            },
          },
        },
  },
}));
