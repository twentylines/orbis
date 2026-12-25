import path from 'node:path';
import { reactRouter } from '@react-router/dev/vite';
import { defineConfig } from 'vite';
import tsconfigPaths from 'vite-tsconfig-paths';

const alias = {
  '@': path.resolve(__dirname, './src'),
};
if (process.env.NODE_ENV === 'production') {
  // @ts-expect-error
  alias['react-dom/server'] = 'react-dom/server.node';
}

// https://vitejs.dev/config/
export default defineConfig(({ isSsrBuild }) => ({
  plugins: [reactRouter(), tsconfigPaths()],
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
            manualChunks: (id) => {
              if (
                id === path.resolve(__dirname, './src/lib/validation-runtime.ts') ||
                /[\\/]node_modules[\\/](?:\.bun[\\/][^\\/]+[\\/]node_modules[\\/])?(?:arktype|@ark[\\/]|arkregex)[\\/]/.test(id)
              ) {
                return 'arktype-runtime';
              }
              // Merging small chunks would otherwise move these into the first load.
              const [, shared] = /[\\/]node_modules[\\/]@(floating-ui(?=[\\/](?:core|dom|utils)[\\/])|simplewebauthn)[\\/]/.exec(id) ?? [];
              return shared;
            },
          },
        },
  },
}));
