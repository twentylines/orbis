import swc from 'unplugin-swc';
import viteTsconfigPaths from 'vite-tsconfig-paths';
import { type Plugin, defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [swc.vite(), viteTsconfigPaths() as unknown] as Plugin[],
  test: {
    maxWorkers: 1,
    testTimeout: 30_000,
    setupFiles: ['src/tests/own-temporary-directory.ts', 'src/tests/real-files.setup.ts'],
    include: [
      'src/core/local-tls/__tests__/*.files.test.ts',
      'src/common/helpers/__tests__/*.files.test.ts',
      'src/modules/apps/__tests__/*.files.test.ts',
      'src/modules/app-stores/__tests__/*.files.test.ts',
      'src/modules/auth/*.files.test.ts',
      'src/modules/auth/__tests__/passkey.controller.test.ts',
      'src/modules/auth/__tests__/passkey.service.test.ts',
      'src/modules/backups/__tests__/*.files.test.ts',
      'src/modules/system-backups/*.files.test.ts',
      'src/modules/system-reset/*.files.test.ts',
      'src/modules/system/sentinel.service.files.test.ts',
      'src/modules/host-updates/*.files.test.ts',
    ],
    reporters: ['default'],
  },
});
