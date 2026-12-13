import { createHash } from 'node:crypto';
import { decodeAppImagePins } from '../docker/app-image-pins';
import { constants } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { type } from 'arktype';
import { settingsSchema } from '@/app.dto';
import { BackupRequirementError } from './backup-files';
import { BackupExtractionBudget } from './backup-extraction-budget';
import { fullBackupLimits, hasInodeLimit } from './backup-limits';
import { createAnchoredBackupLink } from './backup-link-anchor';
import { validateBackupSource, type BackupSourceSeal } from './backup-restore-source';
import type { RestoreFileReview } from './backup-restore-files';
import { preservesRestoreHostPath, readRestoreHostIdentity, type RestoreHostIdentitySeal } from './backup-restore-host-identity';
import { backupMediaPolicy, type FullBackupManifest } from './backup-import';

export const restoreTreeNames = ['state', 'apps', 'repos', 'media', 'user-config', 'traefik', 'app-data'] as const;
export type RestoreTreeName = (typeof restoreTreeNames)[number];
export function restoreTreesForManifest(manifest: FullBackupManifest, preserveLiveProxy = false) {
  if (manifest.version === 3 && manifest.volumes.length)
    throw new BackupRequirementError(
      'This backup needs app volume recovery support before it can be restored. Your current server data has not been replaced.',
    );
  return restoreTreeNames.filter(
    (name) => (!preserveLiveProxy || name !== 'traefik') && (backupMediaPolicy(manifest) === 'included' || name !== 'media'),
  );
}
export type RestoreSettingsOverride = {
  original: { bytes: number; sha256: string };
  replacement: Uint8Array;
};
export type RestoreMaterializeProgress = {
  stage: 'copying' | 'metadata' | 'prepared';
  completedBytes: number;
  totalBytes: number;
  files: number;
  totalFiles: number;
  directories: number;
  totalDirectories: number;
};
type Attributes = { uid: number; gid: number; mode: number; mtime: number };
const failed = () => new BackupRequirementError('Restore files could not be prepared. Your current server data has not been replaced.');
const inside = (root: string, target: string) => target === root || target.startsWith(`${root}${path.sep}`);
const settingsName = 'data/state/settings.json';
const settingsLimit = 1024 * 1024;

function settingsOverride(value: RestoreSettingsOverride | undefined) {
  if (value === undefined) return undefined;
  if (
    !value ||
    !value.original ||
    !Number.isSafeInteger(value.original.bytes) ||
    value.original.bytes < 0 ||
    typeof value.original.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.original.sha256) ||
    !(value.replacement instanceof Uint8Array) ||
    !value.replacement.byteLength ||
    value.replacement.byteLength > settingsLimit
  )
    throw failed();
  const replacement = Buffer.from(value.replacement);
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(replacement));
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    settingsSchema.merge({ allowErrorMonitoring: 'boolean?' }).partial().onUndeclaredKey('reject')(parsed) instanceof type.errors
  )
    throw failed();
  return { original: { ...value.original }, replacement, sha256: createHash('sha256').update(replacement).digest('hex') };
}

async function privateDirectory(directory: string) {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory || (await fs.realpath(directory)) !== directory) throw failed();
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) throw failed();
}
function locate(name: string) {
  const parts = name.split('/');
  const root = parts[0] === 'app-data' ? 'app-data' : parts[0] === 'data' ? parts[1] : undefined;
  if (!restoreTreeNames.includes(root as RestoreTreeName)) throw failed();
  return { root: root as RestoreTreeName, relative: parts.slice(root === 'app-data' ? 1 : 2).join('/') };
}
async function attributes(handle: FileHandle, entry: Attributes) {
  const stat = await handle.stat();
  if (stat.uid !== entry.uid || stat.gid !== entry.gid) await handle.chown(entry.uid, entry.gid);
  await handle.chmod(entry.mode);
  await handle.utimes(entry.mtime / 1000, entry.mtime / 1000);
  await handle.sync();
}

async function capacity(
  roots: Record<RestoreTreeName, string>,
  ledger: string,
  files: { name: string; bytes: number }[],
  directories: { name: string }[],
  activeRoots: readonly RestoreTreeName[],
) {
  const volumes = new Map<bigint, { directory: string; bytes: bigint; inodes: bigint; block: bigint }>();
  const volume = async (directory: string) => {
    const { dev } = await fs.lstat(directory, { bigint: true });
    let item = volumes.get(dev);
    if (!item) {
      const stat = await fs.statfs(directory, { bigint: true });
      if (stat.bsize <= 0n || stat.bsize > 16n * 1024n * 1024n) throw failed();
      item = { directory, bytes: 0n, inodes: 0n, block: stat.bsize };
      volumes.set(dev, item);
    }
    return item;
  };
  const byRoot = new Map<RestoreTreeName, Awaited<ReturnType<typeof volume>>>();
  for (const name of activeRoots) byRoot.set(name, await volume(roots[name]));
  for (const entry of files) {
    if (entry.name === 'data/.env') continue;
    const item = byRoot.get(locate(entry.name).root);
    if (!item) throw failed();
    const size = BigInt(entry.bytes);
    item.bytes += ((size + item.block - 1n) / item.block + 1n) * item.block;
    item.inodes++;
  }
  for (const entry of directories) {
    const target = locate(entry.name);
    if (!target.relative) continue;
    const item = byRoot.get(target.root);
    if (!item) throw failed();
    item.bytes += item.block * 2n;
    item.inodes++;
  }
  const journal = await volume(path.dirname(ledger));
  journal.bytes += 64n * 1024n * 1024n;
  journal.inodes++;
  for (const item of volumes.values()) {
    const stat = await fs.statfs(item.directory, { bigint: true });
    if (
      stat.bavail * stat.bsize < item.bytes + BigInt(fullBackupLimits.reserveBytes) ||
      (hasInodeLimit(stat) && stat.ffree < item.inodes + BigInt(fullBackupLimits.reserveInodes))
    )
      throw new BackupRequirementError(
        'There is not enough free storage or file entries to prepare this restore. Your current server data has not been replaced.',
      );
  }
}

export async function materializeBackupSource(options: {
  directory: string;
  expected: BackupSourceSeal;
  roots: Record<RestoreTreeName, string>;
  ledger: string;
  signal: AbortSignal;
  progress: (value: RestoreMaterializeProgress) => void;
  settingsOverride?: RestoreSettingsOverride;
  hostIdentity?: { directory: string; id: string; seal: RestoreHostIdentitySeal };
  retainedPins?: readonly { name: string; data: Uint8Array }[];
  preserveLiveProxy?: boolean;
}) {
  const { signal, roots } = options;
  try {
    const override = settingsOverride(options.settingsOverride);
    const preserved = options.hostIdentity
      ? await readRestoreHostIdentity(options.hostIdentity.directory, options.hostIdentity.id, options.hostIdentity.seal)
      : undefined;
    const source = await validateBackupSource(options);
    const activeRoots = restoreTreesForManifest(source.manifest, options.preserveLiveProxy);
    const sourceSettings = source.manifest.files.find((entry) => entry.name === settingsName);
    if (override && (!sourceSettings || sourceSettings.bytes !== override.original.bytes || sourceSettings.sha256 !== override.original.sha256))
      throw failed();
    const names = Object.keys(roots);
    if (names.length !== restoreTreeNames.length || names.some((name) => !restoreTreeNames.includes(name as RestoreTreeName))) throw failed();
    if (!path.isAbsolute(options.ledger) || path.resolve(options.ledger) !== options.ledger || inside(source.directory, options.ledger))
      throw failed();
    await privateDirectory(path.dirname(options.ledger));
    const targets = activeRoots.map((name) => roots[name]);
    const preservedRoots = restoreTreeNames.filter((name) => !activeRoots.includes(name)).map((name) => roots[name]);
    for (const directory of targets) {
      await privateDirectory(directory);
      if (
        inside(source.directory, directory) ||
        inside(directory, source.directory) ||
        inside(directory, options.ledger) ||
        preservedRoots.some((other) => inside(other, directory) || inside(directory, other)) ||
        targets.some((other) => other !== directory && (inside(other, directory) || inside(directory, other))) ||
        (await fs.readdir(directory)).length
      )
        throw failed();
    }
    if (new Set(targets).size !== activeRoots.length) throw failed();
    const environment = source.manifest.files.find((entry) => entry.name === 'data/.env');
    if (!environment || !source.manifest.files.some((entry) => entry.name === 'data/state/seed')) throw failed();
    const pinRoot = 'data/state/time-machine/image-pins';
    const generatedPins =
      options.retainedPins === undefined ? undefined : options.retainedPins.map((item) => ({ name: item.name, data: Buffer.from(item.data) }));
    if (
      generatedPins &&
      (generatedPins.length > 512 ||
        new Set(generatedPins.map((item) => item.name)).size !== generatedPins.length ||
        generatedPins.some((item) => !/^[a-f0-9]{64}\.json$/.test(item.name) || !item.data.length || item.data.length > 128 * 1024))
    )
      throw failed();
    for (const entry of generatedPins ?? []) {
      const pins = decodeAppImagePins(entry.data);
      if (`${createHash('sha256').update(pins.appUrn).digest('hex')}.json` !== entry.name) throw failed();
    }
    if (
      generatedPins &&
      (source.manifest.directories.some((entry) => entry.name.startsWith(`${pinRoot}/`)) ||
        source.manifest.files.some(
          (entry) => entry.name.startsWith(`${pinRoot}/`) && !new RegExp(`^${pinRoot}/[a-f0-9]{64}\\.json$`).test(entry.name),
        ))
    )
      throw failed();
    const inputFiles = [
      ...source.manifest.files.map((entry) => ({
        ...entry,
        inputPath: path.join(source.directory, 'content', entry.name),
        omitOutput:
          (!!preserved && preservesRestoreHostPath(entry.name)) ||
          (!!generatedPins && entry.name.startsWith(`${pinRoot}/`)) ||
          (options.preserveLiveProxy && (entry.name === 'data/traefik' || entry.name.startsWith('data/traefik/'))),
      })),
      ...(preserved?.files
        .filter((entry) => !options.preserveLiveProxy || entry.root !== 'traefik')
        .map((entry) => ({ ...entry, omitOutput: false })) ?? []),
    ];
    const effectiveDirectories = [
      ...source.manifest.directories.filter(
        (entry) =>
          (!preserved || !preservesRestoreHostPath(entry.name)) &&
          (!options.preserveLiveProxy || (entry.name !== 'data/traefik' && !entry.name.startsWith('data/traefik/'))),
      ),
      ...(preserved?.directories.filter((entry) => !options.preserveLiveProxy || entry.root !== 'traefik') ?? []),
    ];
    const links = source.manifest.version !== 1 ? (source.manifest.symlinks ?? []) : [];
    if (generatedPins?.length) {
      const uid = process.getuid?.() ?? 0;
      const gid = process.getgid?.() ?? 0;
      for (const name of ['data/state/time-machine', pinRoot]) {
        if (inputFiles.some((entry) => entry.name === name)) throw failed();
        const index = effectiveDirectories.findIndex((entry) => entry.name === name);
        if (index < 0) effectiveDirectories.push({ name, uid, gid, mode: 0o700, mtime: 0 });
        else if (name === pinRoot) {
          const entry = effectiveDirectories[index];
          if (!entry) throw failed();
          effectiveDirectories[index] = { ...entry, uid, gid, mode: 0o700 };
        }
      }
    }
    if (
      inputFiles.filter((entry) => !entry.omitOutput && entry.name !== 'data/.env').length +
        (effectiveDirectories.filter((entry) => locate(entry.name).relative).length + (generatedPins?.length ?? 0) + links.length) >
      fullBackupLimits.entries
    )
      throw failed();
    const totalBytes = inputFiles.reduce((total, entry) => total + entry.bytes, 0);
    if (!Number.isSafeInteger(totalBytes)) throw failed();
    await capacity(
      roots,
      options.ledger,
      inputFiles
        .filter((entry) => !entry.omitOutput)
        .map((entry) => ({
          name: entry.name,
          bytes: override && entry.name === settingsName ? override.replacement.length : entry.bytes,
        }))
        .concat((generatedPins ?? []).map((entry) => ({ name: `${pinRoot}/${entry.name}`, bytes: entry.data.length })))
        .concat(links.map((entry) => ({ name: entry.name, bytes: Buffer.byteLength(entry.target) }))),
      [...effectiveDirectories],
      activeRoots,
    );
    const budgets = Object.fromEntries(activeRoots.map((name) => [name, new BackupExtractionBudget(roots[name])])) as Record<
      RestoreTreeName,
      BackupExtractionBudget
    >;
    const progress: RestoreMaterializeProgress = {
      stage: 'copying',
      completedBytes: 0,
      totalBytes,
      files: 0,
      totalFiles: inputFiles.length + links.length,
      directories: 0,
      totalDirectories: effectiveDirectories.filter((entry) => locate(entry.name).relative).length,
    };
    options.progress({ ...progress });
    signal.throwIfAborted();
    const ledger = await fs.open(options.ledger, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const review: RestoreFileReview = { bytes: 0, sha256: '', files: 0, directories: 0 };
    const digest = createHash('sha256');
    const writeEntry = async (entry: Record<string, unknown>) => {
      signal.throwIfAborted();
      const bytes = Buffer.from(`${JSON.stringify(entry)}\n`);
      review.bytes += bytes.length;
      if (review.bytes > 64 * 1024 * 1024) throw failed();
      await ledger.writeFile(bytes);
      digest.update(bytes);
    };
    const directories = effectiveDirectories
      .map((entry) => ({ ...entry, ...locate(entry.name) }))
      .filter((entry) => entry.relative)
      .sort((a, b) => a.relative.split('/').length - b.relative.split('/').length || a.name.localeCompare(b.name));
    try {
      for (const entry of directories) {
        signal.throwIfAborted();
        await budgets[entry.root].reserve(entry.relative, 'd', 0);
        await fs.mkdir(path.join(roots[entry.root], entry.relative), { mode: 0o700 });
      }
      for (const entry of inputFiles) {
        signal.throwIfAborted();
        const inputPath = entry.inputPath;
        if ((await fs.realpath(inputPath)) !== inputPath) throw failed();
        const input = await fs.open(inputPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        let output: FileHandle | undefined;
        try {
          const before = await input.stat();
          if (
            !before.isFile() ||
            before.nlink !== 1 ||
            before.mode & 0o077 ||
            before.size !== entry.bytes ||
            (process.getuid && before.uid !== process.getuid())
          )
            throw failed();
          const destination = entry.name === 'data/.env' || entry.omitOutput ? undefined : locate(entry.name);
          const replacement = entry.name === settingsName ? override : undefined;
          const openOutput = async (size: number) => {
            if (!destination) throw failed();
            if (!destination.relative) throw failed();
            await budgets[destination.root].reserve(destination.relative, '-', size);
            const outputPath = path.join(roots[destination.root], destination.relative);
            if ((await fs.realpath(path.dirname(outputPath))) !== path.dirname(outputPath)) throw failed();
            return fs.open(outputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          };
          if (destination && !replacement) output = await openOutput(entry.bytes);
          const hash = createHash('sha256');
          let bytes = 0;
          for await (const chunk of input.createReadStream({ autoClose: false, highWaterMark: 64 * 1024, signal })) {
            signal.throwIfAborted();
            bytes += chunk.length;
            if (bytes > entry.bytes) throw failed();
            hash.update(chunk);
            await output?.writeFile(chunk);
            if (destination && output) await budgets[destination.root].written(chunk.length);
            progress.completedBytes += chunk.length;
            options.progress({ ...progress });
          }
          const after = await input.stat();
          if (
            bytes !== entry.bytes ||
            hash.digest('hex') !== entry.sha256 ||
            before.ino !== after.ino ||
            before.dev !== after.dev ||
            before.ctimeMs !== after.ctimeMs ||
            before.mtimeMs !== after.mtimeMs ||
            before.size !== after.size
          )
            throw failed();
          if (replacement && destination) {
            signal.throwIfAborted();
            output = await openOutput(replacement.replacement.length);
            signal.throwIfAborted();
            await output.writeFile(replacement.replacement);
            await budgets[destination.root].written(replacement.replacement.length);
          }
          if (output && destination) {
            await attributes(output, entry);
            await writeEntry({
              root: destination.root,
              name: destination.relative,
              kind: 'file',
              uid: entry.uid,
              gid: entry.gid,
              mode: entry.mode,
              mtime: entry.mtime,
              bytes: replacement ? replacement.replacement.length : entry.bytes,
              sha256: replacement ? replacement.sha256 : entry.sha256,
            });
            review.files++;
          }
          progress.files++;
          options.progress({ ...progress });
        } finally {
          try {
            await output?.close();
          } finally {
            await input.close();
          }
        }
      }
      for (const entry of generatedPins ?? []) {
        signal.throwIfAborted();
        const relative = `time-machine/image-pins/${entry.name}`;
        await budgets.state.reserve(relative, '-', entry.data.length);
        const output = await fs.open(
          path.join(roots.state, relative),
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        const uid = process.getuid?.() ?? 0;
        const gid = process.getgid?.() ?? 0;
        try {
          await output.writeFile(entry.data);
          await budgets.state.written(entry.data.length);
          await attributes(output, { uid, gid, mode: 0o600, mtime: 0 });
        } finally {
          await output.close();
        }
        await writeEntry({
          root: 'state',
          name: relative,
          kind: 'file',
          uid,
          gid,
          mode: 0o600,
          mtime: 0,
          bytes: entry.data.length,
          sha256: createHash('sha256').update(entry.data).digest('hex'),
        });
        review.files++;
      }
      for (const entry of links) {
        signal.throwIfAborted();
        const destination = locate(entry.name);
        if (destination.root !== 'app-data' || !destination.relative) throw failed();
        await budgets[destination.root].reserve(destination.relative, 'l', Buffer.byteLength(entry.target));
        const after = await createAnchoredBackupLink({
          root: roots[destination.root],
          relative: destination.relative,
          target: entry.target,
          uid: entry.uid,
          gid: entry.gid,
          mtime: entry.mtime,
          signal,
        });
        await writeEntry({
          root: destination.root,
          name: destination.relative,
          kind: 'symlink',
          uid: entry.uid,
          gid: entry.gid,
          mode: after.mode & 0o777,
          mtime: entry.mtime,
          target: entry.target,
        });
        review.files++;
        progress.files++;
        options.progress({ ...progress });
      }
      progress.stage = 'metadata';
      options.progress({ ...progress });
      // Restore directory timestamps after creating children; staging roots keep their private target permissions.
      for (const entry of directories.reverse()) {
        signal.throwIfAborted();
        const directory = path.join(roots[entry.root], entry.relative);
        if ((await fs.realpath(directory)) !== directory) throw failed();
        const handle = await fs.open(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          await attributes(handle, entry);
        } finally {
          await handle.close();
        }
        await writeEntry({
          root: entry.root,
          name: entry.relative,
          kind: 'directory',
          uid: entry.uid,
          gid: entry.gid,
          mode: entry.mode,
          mtime: entry.mtime,
        });
        review.directories++;
        progress.directories++;
        options.progress({ ...progress });
      }
      await ledger.sync();
      review.sha256 = digest.digest('hex');
    } finally {
      await ledger.close();
    }
    for (const directory of [...targets, path.dirname(options.ledger)]) {
      const handle = await fs.open(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    signal.throwIfAborted();
    progress.stage = 'prepared';
    options.progress({ ...progress });
    return {
      files: review,
      // The source environment is verified, not installed. Target host configuration must be explicitly rebased.
      environment: { file: path.join(source.directory, 'content', environment.name), bytes: environment.bytes, sha256: environment.sha256 },
      resumeApps: source.resumeApps,
    };
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    if (error instanceof BackupRequirementError) throw error;
    throw failed();
  }
}
