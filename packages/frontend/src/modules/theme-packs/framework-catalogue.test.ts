import { afterEach, expect, test } from 'bun:test';
import { frameworkCatalogueNotice, readFrameworkCatalogue } from './framework-catalogue';
import { frameworkStoreEntries, manageFrameworkPackage, readInstalledFrameworkThemes, type FrameworkPackageAction } from './framework-packages';
import type { ThemeFrameworkCatalogue } from '@runtipi/common/schemas/theme-framework-catalogue';
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const signal = () => new AbortController().signal;
const empty = { schema: 'orbis.theme-framework-catalogue.v1', themes: [] };
function respond(value: unknown, status = 200) {
  globalThis.fetch = (async () => new Response(JSON.stringify(value), { status })) as unknown as typeof fetch;
}
test('accepts real empty and stale validated catalogues, and preserves runtime availability', async () => {
  for (const status of ['ready', 'stale']) {
    respond({ status, catalogue: empty, checkedAt: '2026-11-03T00:00:00.000Z', runtimeAvailable: false });
    expect(await readFrameworkCatalogue(signal())).toMatchObject({ status, catalogue: empty, runtimeAvailable: false });
  }
  respond({ status: 'unavailable', catalogue: null, checkedAt: null, runtimeAvailable: false });
  expect((await readFrameworkCatalogue(signal())).status).toBe('unavailable');
});
test('rejects unsupported or malformed catalogues and surfaces authorization failure', async () => {
  respond({ status: 'ready', catalogue: { schema: 'future', themes: [] }, checkedAt: null, runtimeAvailable: false });
  await expect(readFrameworkCatalogue(signal())).rejects.toThrow();
  respond({ status: 'ready', catalogue: null, checkedAt: null, runtimeAvailable: false });
  await expect(readFrameworkCatalogue(signal())).rejects.toThrow();
  respond({}, 403);
  await expect(readFrameworkCatalogue(signal())).rejects.toThrow('operator');
});

test('mounted catalogue refresh retains stale data and stops while hidden or unmounted', async () => {
  const child = Bun.spawn([process.execPath, new URL('./framework-catalogue.fixture.tsx', import.meta.url).pathname], {
    env: { ...process.env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  expect(stdout).toBe('mounted polling passed');
});

test('catalogue status prioritizes the error while preserving the stale-data explanation', () => {
  const stale = {
    status: 'stale' as const,
    catalogue: { ...empty, schema: 'orbis.theme-framework-catalogue.v1' as const },
    checkedAt: null,
    runtimeAvailable: false,
  };
  expect(frameworkCatalogueNotice(stale, 'Connection failed.')).toBe('Connection failed. Showing the last known catalogue.');
  expect(frameworkCatalogueNotice(stale, '')).toBe('Showing an older theme catalogue.');
  expect(frameworkCatalogueNotice(null, '')).toBe('Loading theme catalogue…');
});

const installedTheme = { id: 'surface-fixture', name: 'Surface Fixture', version: '1.2.1', previousVersion: '1.2.0' };
const packages = { installed: [installedTheme], runtimeAvailable: false };

test('installed themes validate account data and reject duplicate, malformed or unsupported version records', async () => {
  respond(packages);
  await expect(readInstalledFrameworkThemes(signal())).resolves.toEqual(packages);
  for (const entry of [
    [installedTheme, installedTheme],
    [{ ...installedTheme, version: 'v1.2.1' }],
    [{ ...installedTheme, previousVersion: installedTheme.version }],
    [{ ...installedTheme, id: 'surface-fixture/assets' }],
    [{ ...installedTheme, name: '  ' }],
  ]) {
    respond({ ...packages, installed: entry });
    await expect(readInstalledFrameworkThemes(signal())).rejects.toThrow('unsupported');
  }
  respond({}, 403);
  await expect(readInstalledFrameworkThemes(signal())).rejects.toThrow('operator');
});

test('package actions are private, version-specific and same-origin', async () => {
  const seen: { path: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    seen.push({ path, init });
    return Response.json(packages);
  }) as unknown as typeof fetch;
  const actions: FrameworkPackageAction['kind'][] = ['install', 'update', 'rollback', 'remove'];
  for (const kind of actions) {
    await expect(manageFrameworkPackage({ kind, id: installedTheme.id, version: installedTheme.version }, signal())).resolves.toEqual(packages);
  }
  expect(seen.map(({ path, init }) => [path, init?.method])).toEqual([
    ['/api/theme-framework/packages/surface-fixture/1.2.1/install', 'POST'],
    ['/api/theme-framework/packages/surface-fixture/1.2.1/install', 'POST'],
    ['/api/theme-framework/installed/surface-fixture/1.2.1/rollback', 'POST'],
    ['/api/theme-framework/installed/surface-fixture/1.2.1', 'DELETE'],
  ]);
  for (const { init } of seen) expect(init).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
  expect(() => manageFrameworkPackage({ kind: 'remove', id: '../themes', version: '1.2.1' }, signal())).toThrow('valid theme version');
  expect(seen).toHaveLength(4);
});

test('package errors surface verification failures and uncertain requests without assuming the mutation completed', async () => {
  const action = { kind: 'update', id: installedTheme.id, version: '1.2.2' } as const;
  respond({}, 422);
  await expect(manageFrameworkPackage(action, signal())).rejects.toThrow('did not pass verification');
  respond({}, 409);
  await expect(manageFrameworkPackage(action, signal())).rejects.toThrow('Refresh and try again');
  globalThis.fetch = (async () => {
    throw new Error('Transport fixture');
  }) as unknown as typeof fetch;
  await expect(manageFrameworkPackage(action, signal())).rejects.toThrow('Refresh to check the installed version');
});

test('store cards keep installed packages during catalogue outages and use the latest version when present', () => {
  const catalogueItem = {
    id: installedTheme.id,
    name: 'Current Surface',
    version: '1.10.0',
    description: 'New tones',
    author: 'Test author',
  } as ThemeFrameworkCatalogue['themes'][number];
  const catalogue: ThemeFrameworkCatalogue = {
    schema: 'orbis.theme-framework-catalogue.v1',
    themes: [{ ...catalogueItem, version: '1.3.0' }, catalogueItem],
  };
  expect(frameworkStoreEntries(catalogue, packages, '')).toEqual([{ id: installedTheme.id, installed: installedTheme, catalogue: catalogueItem }]);
  expect(frameworkStoreEntries(null, packages, 'fixture')).toEqual([{ id: installedTheme.id, installed: installedTheme }]);
  expect(frameworkStoreEntries(null, packages, 'missing')).toEqual([]);
});

test('an account that used an old theme pack sees Default in Settings and the store without a request', async () => {
  const child = Bun.spawn([process.execPath, new URL('./theme-packs-catalogue.fixture.tsx', import.meta.url).pathname], {
    cwd: new URL('../../..', import.meta.url).pathname,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, stderr, stdout }).toEqual({ code: 0, stderr: '', stdout: 'theme catalogue passed' });
});
