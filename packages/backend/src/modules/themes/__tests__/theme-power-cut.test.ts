import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeStoreService } from '../theme-store.service';
import { folder, replacing } from './theme-package.fixture';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');

let dataDir: string;
const logger = { error: vi.fn(), warn: vi.fn() } as unknown as LoggerService;
const start = () => new ThemeStoreService({ get: () => ({ dataDir }) } as unknown as ConfigurationService, logger);
const themes = (...names: string[]) => path.join(dataDir, 'state', 'themes', ...names);
const list = async (store: ThemeStoreService) => (await store.installed()).themes.map(({ id, version }) => `${id} ${version}`);

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-themes-'));
  await fs.mkdir(path.join(dataDir, 'state'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dataDir, { recursive: true, force: true });
});

it.each(['install', 'update', 'remove'] as const)(
  'leaves the state before or after when an %s is cut off anywhere',
  async (action) => {
    const act = async (store: ThemeStoreService) =>
      action === 'install'
        ? store.install(folder('lake'), 'file', await replacing(store, 'lake'))
        : action === 'update'
          ? store.install(folder('hills', '2.0.0'), 'file', await replacing(store))
          : store.remove('hills');
    const methods = ['open', 'rename', 'mkdir', 'rm', 'readdir'] as const;
    const seen = new Set<string>();
    for (let cut = 1; ; cut++) {
      await fs.rm(themes(), { recursive: true, force: true });
      const store = start();
      await store.install(folder('hills'), 'file');
      await store.choose(7, { theme: 'hills' });
      let calls = 0;
      const spies = methods.map((method) => {
        const original = fs[method] as (...values: unknown[]) => Promise<unknown>;
        return vi.spyOn(fs, method).mockImplementation(((...values: unknown[]) => {
          if (++calls >= cut) return Promise.reject(new Error('The power is gone.'));
          return original(...values);
        }) as never);
      });
      await act(store).catch(() => undefined);
      for (const spy of spies) spy.mockRestore();

      const after = start();
      const state = (await list(after)).join(', ');
      const before = 'hills 1.0.0';
      const done = { install: 'hills 1.0.0, lake 1.0.0', update: 'hills 2.0.0', remove: '' }[action];
      expect([before, done]).toContain(state);
      const { look } = await after.current(7);
      expect(look?.version).toBe({ [before]: '1.0.0', 'hills 1.0.0, lake 1.0.0': '1.0.0', 'hills 2.0.0': '2.0.0', '': undefined }[state]);
      seen.add(state);
      await act(after).catch((error) => expect(error.message).toBe('This theme is not installed.'));
      expect((await list(after)).join(', ')).toBe(done);
      if (action === 'remove') {
        await after.install(folder('hills'), 'file');
        expect((await after.current(7)).look).toBeNull();
      }
      if (calls < cut) break;
    }
    expect(seen.size).toBe(2);
  },
  60_000,
);
