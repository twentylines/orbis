import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, vi } from 'vitest';

const data = vi.hoisted(() => ({ directory: '' }));
data.directory = mkdtempSync(path.join(tmpdir(), 'orbis-data-'));

vi.mock('@/common/constants', async (original) => ({
  ...(await original<typeof import('@/common/constants')>()),
  get DATA_DIR() {
    return data.directory;
  },
}));

afterAll(() => rmSync(data.directory, { recursive: true, force: true }));
