import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { resetInstallReceipt } from './services/install-recovery-review.service';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  hasInstallRequestHold,
  installRequestDirectory,
  onlySpentInstallRequests,
  reserveInstallRequest,
  reopenSpentInstallRequest,
  takeInstallRequestReceipt,
  verifyInstallRequestOwnership,
} from './install-request-receipt';

let root: string;
const urn = createAppUrn('fixture', 'catalogue');
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-install-store-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it('keeps legacy absence clear only while the configured data root exists', async () => {
  await expect(hasInstallRequestHold(root, urn)).resolves.toBe(false);
  await expect(hasInstallRequestHold(path.join(root, 'missing'), urn)).rejects.toMatchObject({ code: 'ENOENT' });
  const directory = installRequestDirectory(root, urn);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await expect(hasInstallRequestHold(root, urn)).resolves.toBe(false);
  await fs.writeFile(path.join(directory, 'pending'), '', { mode: 0o600 });
  await expect(hasInstallRequestHold(root, urn)).resolves.toBe(true);
});

it('refuses an empty replacement observed through a pathname after opening the held directory', async () => {
  const directory = installRequestDirectory(root, urn);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(directory, 'pending'), '', { mode: 0o600 });
  const readdir = fs.readdir.bind(fs) as (name: string) => Promise<string[]>;
  vi.spyOn(fs, 'readdir').mockImplementationOnce((async (name: string) => {
    await fs.rename(directory, `${directory}-original`);
    await fs.mkdir(directory, { mode: 0o700 });
    return readdir(name);
  }) as unknown as typeof fs.readdir);
  await expect(hasInstallRequestHold(root, urn)).rejects.toThrow('changed');
  expect(await fs.readdir(`${directory}-original`)).toEqual(['pending']);
});

it('requires the recorded receipt directory snapshot to retain private permissions', async () => {
  const directory = installRequestDirectory(root, urn);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const readdir = fs.readdir.bind(fs) as (name: string) => Promise<string[]>;
  let changed = false;
  vi.spyOn(fs, 'readdir').mockImplementationOnce((async (name: string) => {
    await fs.chmod(directory, 0o755);
    changed = true;
    return readdir(name);
  }) as unknown as typeof fs.readdir);
  await expect(hasInstallRequestHold(root, urn)).rejects.toThrow('storage is unavailable');
  expect(changed).toBe(true);
});

async function owned() {
  const request = { requestId: randomUUID(), owner: randomUUID(), skipRun: false };
  const app = { id: 7, createdAt: 123, appName: 'fixture', appStoreSlug: 'catalogue', version: 1 };
  await reserveInstallRequest(root, urn, request, async () => app);
  const cleanup = await takeInstallRequestReceipt(root, { ...request, app });
  if (!cleanup) throw new Error('Missing claimed request');
  const directory = installRequestDirectory(root, urn);
  const entry = (await fs.readdir(directory)).find((name) => name.startsWith('spent-'));
  if (!entry) throw new Error('Missing spent receipt');
  return {
    cleanup,
    ownership: cleanup.ownership,
    request,
    app,
    directory,
    spentDirectory: path.join(directory, entry),
    spent: path.join(directory, entry, request.requestId),
  };
}
it('retains live request ownership after claiming and expires it only when spent custody is removed', async () => {
  const value = await owned();
  expect(await verifyInstallRequestOwnership(value.ownership, urn, value.request.requestId)).toEqual(value.app);
  expect(Object.isFrozen(value.ownership)).toBe(true);
  expect(Object.isFrozen(value.ownership.reservation)).toBe(true);
  expect(await hasInstallRequestHold(root, urn)).toBe(true);
  await value.cleanup();
  await expect(verifyInstallRequestOwnership(value.ownership, urn, value.request.requestId)).rejects.toThrow();
  expect(await hasInstallRequestHold(root, urn)).toBe(false);
});
it('rejects a copied or deserialized claim and mismatched request or app identities', async () => {
  const value = await owned();
  for (const copy of [{ ...value.ownership }, JSON.parse(JSON.stringify(value.ownership))])
    await expect(verifyInstallRequestOwnership(copy, urn, value.request.requestId)).rejects.toThrow();
  await expect(verifyInstallRequestOwnership(value.ownership, urn, randomUUID())).rejects.toThrow();
  await expect(verifyInstallRequestOwnership(value.ownership, createAppUrn('other', 'catalogue'), value.request.requestId)).rejects.toThrow();
  expect(await verifyInstallRequestOwnership(value.ownership, urn, value.request.requestId)).toEqual(value.app);
});
it.each(['bytes', 'replacement', 'link', 'permissions', 'original-name', 'extra-entry', 'parent'] as const)(
  'keeps custody and refuses a changed claimed receipt: %s',
  async (fault) => {
    const value = await owned();
    if (fault === 'bytes') await fs.writeFile(value.spent, 'changed');
    if (fault === 'replacement') {
      const replacement = path.join(root, 'replacement');
      await fs.writeFile(replacement, await fs.readFile(value.spent), { mode: 0o600 });
      await fs.rename(replacement, value.spent);
    }
    if (fault === 'link') await fs.link(value.spent, path.join(root, 'alias'));
    if (fault === 'permissions') await fs.chmod(value.spent, 0o644);
    if (fault === 'original-name') await fs.writeFile(path.join(value.directory, value.request.requestId), 'changed');
    if (fault === 'extra-entry') await fs.writeFile(path.join(value.spentDirectory, 'unexpected'), 'kept');
    if (fault === 'parent') {
      await fs.rename(value.spentDirectory, `${value.spentDirectory}-retained`);
      await fs.mkdir(value.spentDirectory, { mode: 0o700 });
      await fs.writeFile(value.spent, 'replacement');
    }
    await expect(verifyInstallRequestOwnership(value.ownership, urn, value.request.requestId)).rejects.toThrow();
    await expect(value.cleanup()).rejects.toThrow();
    expect(await hasInstallRequestHold(root, urn)).toBe(true);
    expect(await fs.lstat(value.spent)).toBeTruthy();
  },
);

it('retains an existing draft origin after reopening a spent receipt', async () => {
  const request = { requestId: randomUUID(), owner: randomUUID(), skipRun: true };
  const app = { id: 7, createdAt: 123, appName: 'fixture', appStoreSlug: 'catalogue', version: 1, preserveExisting: true as const };
  await reserveInstallRequest(root, urn, request, async () => app);
  expect(await takeInstallRequestReceipt(root, { ...request, app: { ...app, preserveExisting: undefined } })).toBeUndefined();
  const cleanup = await takeInstallRequestReceipt(root, { ...request, app });
  expect(cleanup).toBeTypeOf('function');
  const resumed = await reopenSpentInstallRequest(root, urn, request.requestId);
  expect(resumed?.reservation).toEqual(app);
  expect(resumed?.skipRun).toBe(true);
  await resumed?.verify();
  await resumed?.retire();
  expect(await hasInstallRequestHold(root, urn)).toBe(false);
  if (cleanup) await expect(verifyInstallRequestOwnership(cleanup.ownership, urn, request.requestId)).rejects.toThrow();
});

it.each([false, 'true', 1])('rejects a malformed saved-draft origin marker without deleting evidence: %s', async (origin) => {
  const request = { requestId: randomUUID(), owner: randomUUID(), skipRun: false };
  const app = { id: 7, createdAt: 123, appName: 'fixture', appStoreSlug: 'catalogue', version: 1, preserveExisting: true as const };
  await reserveInstallRequest(root, urn, request, async () => app);
  const directory = installRequestDirectory(root, urn);
  const filename = path.join(directory, request.requestId);
  const body = JSON.parse(await fs.readFile(filename, 'utf8'));
  body[8] = origin;
  await fs.writeFile(filename, JSON.stringify(body));
  expect(await takeInstallRequestReceipt(root, { ...request, app })).toBeUndefined();
  expect(await hasInstallRequestHold(root, urn)).toBe(true);
  expect(await fs.readFile(filename, 'utf8')).toBe(JSON.stringify(body));
});

it('allows erasure only for a spent installation matching the stopped app', async () => {
  const request = { requestId: randomUUID(), owner: randomUUID(), skipRun: false };
  const app = { id: 7, createdAt: 123, appName: 'fixture', appStoreSlug: 'catalogue', version: 4, status: 'stopped' };
  await reserveInstallRequest(root, urn, request, async () => app);
  await expect(resetInstallReceipt(root, urn, app)).rejects.toThrow();
  await takeInstallRequestReceipt(root, { ...request, app });
  for (const change of [{ id: 8 }, { createdAt: 124 }, { version: 5 }, { status: 'running' }]) {
    await expect(resetInstallReceipt(root, urn, { ...app, ...change })).rejects.toThrow();
  }
  const receipt = await resetInstallReceipt(root, urn, app);
  expect(await hasInstallRequestHold(root, urn)).toBe(true);
  await receipt?.retire();
  expect(await hasInstallRequestHold(root, urn)).toBe(false);
});

it('tells requests that a worker took from one that still waits', async () => {
  const directory = installRequestDirectory(root, urn);
  const id = randomUUID();
  expect(await onlySpentInstallRequests(root, urn)).toBe(false);
  await fs.mkdir(path.join(directory, `completed-${id}`), { recursive: true, mode: 0o700 });
  expect(await onlySpentInstallRequests(root, urn)).toBe(true);
  await fs.mkdir(path.join(directory, 'spent-abcdef'));
  expect(await onlySpentInstallRequests(root, urn)).toBe(true);
  await fs.writeFile(path.join(directory, id), '', { mode: 0o600 });
  expect(await onlySpentInstallRequests(root, urn)).toBe(false);
});
