import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { absent, exists, isMissing, readPrivateFile } from '@/common/read-private-file';
import { syncExactDirectory, syncFile } from '@/common/sync-directory';
import { sha256Hex, UUID_V4 } from '@/common/values';
import type { AppUrn } from '@runtipi/common/types';
import { type } from 'arktype';
import type { InstallAppReservation } from '../apps/apps.repository';

type Reservation = InstallAppReservation & { version: number };
type InstallRequest = {
  requestId: string;
  owner: string;
  app: Reservation;
  skipRun: boolean;
};
type InstallRequestDraft = Omit<InstallRequest, 'app'>;
type Receipt = { bytes: Buffer; info: BigIntStats };

declare const ownershipBrand: unique symbol;
/** Live ownership of a claimed request. Copies and deserialized records cannot authorize installation. */
export type InstallRequestOwnership = Readonly<{
  appUrn: AppUrn;
  requestId: string;
  skipRun: boolean;
  reservation: Readonly<Reservation>;
  [ownershipBrand]: true;
}>;
const ownershipChecks = new WeakMap<InstallRequestOwnership, () => Promise<void>>();
const ownershipFailure = () => new Error('The app install request ownership could not be verified. Its files were preserved.');
export async function verifyInstallRequestOwnership(ownership: InstallRequestOwnership, appUrn: AppUrn, requestId: string) {
  const verify = ownershipChecks.get(ownership);
  if (!verify || ownership.appUrn !== appUrn || ownership.requestId !== requestId) throw ownershipFailure();
  await verify();
  return { ...ownership.reservation };
}
const directoryIdentity = (info: BigIntStats) => [info.dev, info.ino, info.uid, info.gid, info.mode].join(':');
const fileIdentity = (info: BigIntStats) => [directoryIdentity(info), info.nlink, info.size, info.mtimeNs, info.ctimeNs].join(':');
const spentDirectory = /^spent-[a-zA-Z0-9]{6}$/;

export function installRequestDirectory(dataDir: string, appUrn: AppUrn) {
  return path.join(dataDir, 'state', 'orbis-install-requests', sha256Hex(appUrn));
}

const owner = type(UUID_V4);
const row = ['number.integer > 0', 'number.integer >= 0', 'string', 'string', 'boolean', 'number.integer >= 0'] as const;
const receiptSchema = type(['2', owner, ...row]).or(['3', owner, ...row, 'true']);

function receiptBytes({ owner, app, skipRun }: InstallRequest) {
  const fields = [owner, app.id, app.createdAt, app.appName, app.appStoreSlug, skipRun, app.version];
  return Buffer.from(JSON.stringify(receiptSchema.assert(app.preserveExisting ? [3, ...fields, true] : [2, ...fields])));
}

function parseReceipt(bytes: Buffer, requestId: string, appUrn: AppUrn): InstallRequest {
  const [kind, owner, id, createdAt, appName, appStoreSlug, skipRun, version] = receiptSchema.assert(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
  );
  const app = { id, createdAt, appName, appStoreSlug, version, ...(kind === 3 ? { preserveExisting: true as const } : {}) };
  const request = { owner, requestId, skipRun, app };
  if (createAppUrn(appName, appStoreSlug) !== appUrn || !receiptBytes(request).equals(bytes)) throw ownershipFailure();
  return request;
}

const readReceipt = (file: string, fail: (link?: Error) => Error = ownershipFailure): Promise<Receipt> =>
  readPrivateFile(file, { maximum: 4096, exact: true, fail });

async function requireReceipt(file: string, { bytes, info }: Receipt) {
  const current = await readReceipt(file);
  if (fileIdentity(current.info) !== fileIdentity(info) || !current.bytes.equals(bytes)) throw ownershipFailure();
}

/** The configured store must exist. Only what Orbis keeps receipts in may be absent, and must then stay so. */
async function sealDirectories(dataDir: string, directory: string, selected?: string) {
  const names = [dataDir, path.join(dataDir, 'state'), path.dirname(directory), directory, ...(selected ? [selected] : [])];
  const inspect = async (name: string, index: number) => {
    const info = await fs.lstat(name, { bigint: true });
    if (!info.isDirectory() || (index > 1 && (info.mode & 0o077n || (process.geteuid && info.uid !== BigInt(process.geteuid())))))
      throw new Error('Install request storage is unavailable.');
    return directoryIdentity(info);
  };
  const sealed = [await inspect(dataDir, 0)];
  for (const [index, name] of names.entries()) {
    if (!index) continue;
    const identity = await inspect(name, index).catch(absent);
    if (!identity) break;
    sealed.push(identity);
  }
  return {
    complete: sealed.length === names.length,
    verify: async () => {
      for (const [index, name] of names.slice(0, sealed.length + 1).entries())
        if (index === sealed.length ? await exists(name) : (await inspect(name, index)) !== sealed[index])
          throw new Error('Install request storage changed while it was being checked.');
    },
  };
}

export async function hasInstallRequestHold(dataDir: string, appUrn: AppUrn) {
  const directory = installRequestDirectory(dataDir, appUrn);
  const { complete, verify } = await sealDirectories(dataDir, directory);
  const present = complete && (await fs.readdir(directory)).length > 0;
  await verify();
  return present;
}

export async function reserveInstallRequest<T extends Reservation>(
  dataDir: string,
  appUrn: AppUrn,
  request: InstallRequestDraft,
  createApp: () => Promise<T>,
) {
  if (!UUID_V4.test(request.requestId)) throw new Error('Invalid install request ID.');
  const directory = installRequestDirectory(dataDir, appUrn);
  const root = path.dirname(directory);
  const state = path.dirname(root);
  await syncExactDirectory(dataDir);
  await fs.mkdir(state, { recursive: true, mode: 0o700 });
  await syncExactDirectory(state);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await sealDirectories(dataDir, directory);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await sealDirectories(dataDir, directory);
  const handle = await fs.open(path.join(directory, request.requestId), 'wx', 0o600);
  try {
    // An empty provisional receipt holds the URN if row creation is interrupted.
    await handle.sync();
    for (const name of [directory, root, state, dataDir]) await syncExactDirectory(name);
    const app = await createApp();
    if (createAppUrn(app.appName, app.appStoreSlug) !== appUrn) throw new Error('The app install reservation returned a different app.');
    await handle.writeFile(receiptBytes({ ...request, app }));
    await handle.sync();
    return app;
  } finally {
    await handle.close();
  }
}

/** Reservations that no worker ever claimed, so nothing was installed for them. One that was interrupted while it was written names no app. */
export async function readUnclaimedInstallRequests(dataDir: string) {
  const root = path.dirname(installRequestDirectory(dataDir, '' as AppUrn));
  const unclaimed = [];
  for (const name of (await fs.readdir(root).catch(absent)) ?? []) {
    const directory = path.join(root, name);
    try {
      const { complete, verify } = await sealDirectories(dataDir, directory);
      const [requestId = '', ...others] = await fs.readdir(directory);
      if (!complete || others.length || !UUID_V4.test(requestId)) continue;
      const file = path.join(directory, requestId);
      const receipt = await readReceipt(file);
      const [, , , , appName, appStoreSlug] = receipt.bytes.length ? receiptSchema.assert(JSON.parse(receipt.bytes.toString())) : [];
      const appUrn = appName && appStoreSlug ? createAppUrn(appName, appStoreSlug) : null;
      if (appUrn && installRequestDirectory(dataDir, appUrn) !== directory) continue;
      unclaimed.push({
        requestId,
        directory,
        reserved: appUrn && parseReceipt(receipt.bytes, requestId, appUrn),
        remove: async () => {
          await verify();
          await requireReceipt(file, receipt);
          await fs.unlink(file);
          await syncExactDirectory(directory);
        },
      });
    } catch {
      // What cannot be read keeps its app held for a review.
    }
  }
  return unclaimed;
}

/** Watches over a claimed receipt, or over the empty directory that is left once it has been deleted. */
async function takeCustody(dataDir: string, directory: string, selected: string, requestId: string, receipt: Receipt | null) {
  const { verify: verifyDirectories } = await sealDirectories(dataDir, directory, selected);
  let retired = false;
  const verify = async () => {
    try {
      if (retired || (await exists(path.join(directory, requestId)))) throw ownershipFailure();
      await verifyDirectories();
      if ((await fs.readdir(selected)).join('\0') !== (receipt ? requestId : '')) throw ownershipFailure();
      if (receipt) await requireReceipt(path.join(selected, requestId), receipt);
    } catch {
      throw ownershipFailure();
    }
  };
  const retire = async () => {
    await verify();
    const completed = path.join(directory, `completed-${requestId}`);
    if (receipt) {
      if (selected !== completed) {
        if (await exists(completed)) throw ownershipFailure();
        await fs.rename(selected, completed);
        await syncExactDirectory(directory);
      }
      const file = path.join(completed, requestId);
      await requireReceipt(file, receipt);
      await fs.unlink(file);
      await syncExactDirectory(completed);
    }
    await fs.rmdir(completed);
    retired = true;
    await syncExactDirectory(directory);
  };
  await verify();
  return { verify, retire };
}

export async function takeInstallRequestReceipt(dataDir: string, request: InstallRequest) {
  if (!UUID_V4.test(request.requestId)) return undefined;
  const { requestId, skipRun, app } = request;
  const appUrn = createAppUrn(app.appName, app.appStoreSlug);
  const directory = installRequestDirectory(dataDir, appUrn);
  const file = path.join(directory, requestId);
  const unclaimable = ownershipFailure();
  try {
    if (!(await sealDirectories(dataDir, directory)).complete) return undefined;
    const expected = receiptBytes(request);
    const { bytes, info } = await readReceipt(file, (link) => link ?? unclaimable);
    if (!bytes.equals(expected)) return undefined;

    // Claim by moving the unique name to a different destination for each contender.
    // Concurrent unlink calls can both report success for the same pathname.
    const selected = await fs.mkdtemp(path.join(directory, 'spent-'));
    const spent = path.join(selected, requestId);
    try {
      await fs.rename(file, spent);
    } catch (error) {
      await fs.rmdir(selected).catch(() => undefined);
      throw error;
    }
    const moved = await readReceipt(spent);
    if (directoryIdentity(moved.info) !== directoryIdentity(info) || !moved.bytes.equals(expected)) throw ownershipFailure();
    await syncFile(spent);
    await syncExactDirectory(selected);
    await syncExactDirectory(directory);

    const { verify, retire } = await takeCustody(dataDir, directory, selected, requestId, moved);
    const reservation = Object.freeze(parseReceipt(expected, requestId, appUrn).app);
    const ownership = Object.freeze({ appUrn, requestId, skipRun, reservation }) as InstallRequestOwnership;
    ownershipChecks.set(ownership, verify);
    return Object.freeze(Object.assign(retire, { ownership }));
  } catch (error) {
    if (isMissing(error) || error === unclaimable) return undefined;
    throw error;
  }
}

/** Reopens custody for outcome verification only. This deliberately cannot mint InstallRequestOwnership or execute installation. */
export async function reopenSpentInstallRequest(dataDir: string, appUrn: AppUrn, requestId: string) {
  if (!UUID_V4.test(requestId)) return;
  const directory = installRequestDirectory(dataDir, appUrn);
  if (!(await sealDirectories(dataDir, directory)).complete) return;
  const [name, ...others] = await fs.readdir(directory);
  if (!name) return;
  if (others.length) throw ownershipFailure();
  const completed = name === `completed-${requestId}`;
  if (!completed && !spentDirectory.test(name)) return;
  const selected = path.join(directory, name);
  const deleted = completed && (await fs.readdir(selected)).length === 0;
  const receipt = deleted ? null : await readReceipt(path.join(selected, requestId));
  const request = receipt && parseReceipt(receipt.bytes, requestId, appUrn);
  return Object.freeze({
    reservation: request && Object.freeze(request.app),
    skipRun: request?.skipRun ?? null,
    ...(await takeCustody(dataDir, directory, selected, requestId, receipt)),
  });
}

/** A worker took every request here, and some may already have given theirs back. */
export async function onlySpentInstallRequests(dataDir: string, appUrn: AppUrn) {
  const names = (await fs.readdir(installRequestDirectory(dataDir, appUrn)).catch(absent)) ?? [];
  return names.length > 0 && names.every((name) => spentDirectory.test(name) || name.startsWith('completed-'));
}

/** The app is gone and the caller holds it, so none of its requests can still be at work. */
export async function forgetInstallRequests(dataDir: string, appUrn: AppUrn) {
  const directory = installRequestDirectory(dataDir, appUrn);
  if (!(await exists(directory))) return;
  await fs.rm(directory, { recursive: true, force: true });
  await syncExactDirectory(path.dirname(directory));
}

/** Describes the hold on an app for a review. It authorizes nothing. */
export async function readInstallHold(dataDir: string, appUrn: AppUrn) {
  const fail = () => new Error('The install recovery record is invalid or changed.');
  const directory = installRequestDirectory(dataDir, appUrn);
  if (!(await sealDirectories(dataDir, directory)).complete) return null;
  const [name, ...others] = await fs.readdir(directory);
  if (!name) return null;
  const spent = spentDirectory.test(name);
  const selected = spent ? path.join(directory, name) : directory;
  const { verify } = await sealDirectories(dataDir, directory, spent ? selected : undefined);
  const [requestId = '', ...more] = spent ? await fs.readdir(selected) : [name];
  if (others.length || more.length || !UUID_V4.test(requestId)) throw fail();
  const file = path.join(selected, requestId);
  const receipt = await readReceipt(file, fail);
  const phase = spent ? ('spent' as const) : receipt.bytes.length ? ('pending' as const) : ('provisional' as const);
  return {
    requestId,
    phase,
    /** In seconds. The receipt is written before the install begins and never changed. */
    since: Number(receipt.info.mtimeMs / 1000n),
    row: phase === 'provisional' ? null : parseReceipt(receipt.bytes, requestId, appUrn).app,
    verify: async () => {
      await verify();
      await requireReceipt(file, receipt);
    },
  };
}
