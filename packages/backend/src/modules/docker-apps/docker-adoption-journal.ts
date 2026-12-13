import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { dockerAppHash, dockerId } from './docker-apps.model';

type AdoptionClaim = { sourceId: string; target: string; reviewId: string; installId: string };
const invalid = () => new Error('An app adoption needs recovery. Preserve the original deployment and its adoption record.');
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const requestId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const urn = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}:[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/;

const migrationState = (dataDir: string) => path.join(dataDir, 'state', 'orbis-app-migrations');
const location = (dataDir: string) => path.join(migrationState(dataDir), 'docker-adoptions');
const fileName = (target: string) => `${dockerAppHash(target)}.json`;
const absent = (error: NodeJS.ErrnoException) => error.code === 'ENOENT';

async function privateDirectory(name: string, parent: Awaited<ReturnType<typeof fs.open>>, create: boolean) {
  if (create) {
    await fs.mkdir(name, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    await parent.sync();
  }
  const directory = await fs.open(name, directoryFlags);
  try {
    const info = await directory.stat();
    if (info.uid !== process.geteuid?.() || (info.mode & 0o777) !== 0o700) throw invalid();
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

async function openJournal(dataDir: string, create: boolean) {
  const state = await fs.open(path.join(dataDir, 'state'), directoryFlags);
  let parent: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    // The existing migration recovery namespace is excluded from portable backups.
    const namespace = process.platform === 'linux' ? `/proc/self/fd/${state.fd}/orbis-app-migrations` : migrationState(dataDir);
    parent = await privateDirectory(namespace, state, create);
    const name = process.platform === 'linux' ? `/proc/self/fd/${parent.fd}/docker-adoptions` : location(dataDir);
    return await privateDirectory(name, parent, create);
  } finally {
    try {
      await parent?.close();
    } finally {
      await state.close();
    }
  }
}

const inside = (dataDir: string, fd: number, name: string) =>
  process.platform === 'linux' ? `/proc/self/fd/${fd}/${name}` : path.join(location(dataDir), name);

async function readClaim(file: string) {
  const handle = await fs.open(file, readFlags);
  try {
    const info = await handle.stat();
    if (info.uid !== process.geteuid?.() || !info.isFile() || info.nlink < 1 || info.nlink > 2 || info.mode & 0o077 || info.size > 2048)
      throw invalid();
    const value = JSON.parse((await handle.readFile()).toString('utf8')) as AdoptionClaim;
    if (
      !value ||
      Object.keys(value).length !== 4 ||
      !urn.test(value.target) ||
      !dockerId.test(value.sourceId) ||
      !dockerId.test(value.reviewId) ||
      !requestId.test(value.installId)
    )
      throw invalid();
    return value;
  } finally {
    await handle.close();
  }
}

export async function hasPendingDockerAdoption(dataDir: string, target: string) {
  const directory = await openJournal(dataDir, false).catch((error: NodeJS.ErrnoException) => {
    if (!absent(error)) throw error;
  });
  if (!directory) return false;
  try {
    const claim = await readClaim(inside(dataDir, directory.fd, fileName(target))).catch((error: NodeJS.ErrnoException) => {
      if (!absent(error)) throw error;
    });
    if (claim && claim.target !== target) throw invalid();
    return claim !== undefined;
  } finally {
    await directory.close();
  }
}

export async function readPendingDockerAdoption(dataDir: string, sourceId: string) {
  const directory = await openJournal(dataDir, false).catch((error: NodeJS.ErrnoException) => {
    if (!absent(error)) throw error;
  });
  if (!directory) return;
  try {
    const records = await fs.readdir(inside(dataDir, directory.fd, '.'));
    if (records.length > 4096) throw invalid();
    let selected: AdoptionClaim | undefined;
    for (const name of records) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const claim = await readClaim(inside(dataDir, directory.fd, name)).catch((error: NodeJS.ErrnoException) => {
        if (!absent(error)) throw error;
      });
      if (claim && fileName(claim.target) !== name) throw invalid();
      if (claim?.sourceId === sourceId) {
        if (selected) throw invalid();
        selected = claim;
      }
    }
    return selected;
  } finally {
    await directory.close();
  }
}

export async function assertExternalAdoptionSourceAvailable(dataDir: string, sourceId: string, reviewId?: string) {
  const claim = await readPendingDockerAdoption(dataDir, sourceId);
  if (claim && claim.reviewId !== reviewId) throw invalid();
}

export async function holdDockerAdoption(dataDir: string, claim: AdoptionClaim) {
  const directory = await openJournal(dataDir, true);
  const targetFile = inside(dataDir, directory.fd, fileName(claim.target));
  const temporary = inside(dataDir, directory.fd, `writing-${randomUUID()}.tmp`);
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(claim));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.link(temporary, targetFile).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    } finally {
      await fs.unlink(temporary);
    }
    await directory.sync();
    const saved = await readClaim(targetFile);
    if (dockerAppHash(saved) !== dockerAppHash(claim)) throw invalid();
    return {
      async finish() {
        if (dockerAppHash(await readClaim(targetFile)) !== dockerAppHash(claim)) throw invalid();
        await fs.unlink(targetFile);
        await directory.sync();
      },
      close: () => directory.close(),
    };
  } catch (error) {
    await directory.close();
    throw error;
  }
}
