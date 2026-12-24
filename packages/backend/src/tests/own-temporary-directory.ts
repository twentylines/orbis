import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

// A starting backup manager removes every abandoned copy it finds, also those of a test beside it.
const shared = process.env.TMPDIR;
const own = mkdtempSync(path.join(realpathSync(tmpdir()), 'orbis-test-'));
process.env.TMPDIR = own;

afterAll(() => {
  if (shared === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = shared;
  rmSync(own, { recursive: true, force: true });
});
