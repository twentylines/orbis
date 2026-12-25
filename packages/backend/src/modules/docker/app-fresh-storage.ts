import { createPrivateFile } from '@/common/write-private-file';
import { syncExactDirectory } from '@/common/sync-directory';
import { SHA256, sha256Hex, isRecord } from '@/common/values';
import { absent, isMissing } from '@/common/read-private-file';
import { containerOwner } from '../apps/app-data-permissions';
import { appUpdateStorage } from './app-image-pins';
import { resolvePackageLink } from '../app-stores/app-package-links';
import { readAppContainerInventory as containers, appContainerMounts as mounts, requireAppStorageOwners } from './app-storage-inventory';
import fs, { constants } from 'node:fs/promises';
import path from 'node:path';
import type Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import { AppStorageWitness, type AppStorageObservation } from '../host-updates/app-storage-observation';
import { migrationStorageHash } from '../backups/app-migration-journal';
import { AppUpdateStage, type FreshInstallState } from './app-update-stage';
import { awaitedHelpers, hasFinished } from './finished-containers';
import { MigrationEngineError, migrationEngineRequest, migrationStopped } from './app-migration-engine';

// A new directory holds nothing yet that a program with access to the whole server could have written.
const noForeignWriters = (...[docker, observed, ids, volumes]: Parameters<typeof requireAppStorageOwners>) =>
  requireAppStorageOwners(docker, observed, ids, volumes, true);
const fail = () => new Error('Fresh app storage could not be verified. Existing data and the saved install were kept.');
const volumeName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/;
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => (isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item));
const hash = (value: unknown) => sha256Hex(canonical(value));
const absolute = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.startsWith('/') &&
  path.posix.normalize(value) === value &&
  Buffer.byteLength(value) <= 4096 &&
  !/[\0\r\n\\]/.test(value);
const within = (root: string, target: string) => target === root || target.startsWith(`${root}/`);
/** Docker reports paths without the slash that some apps write at their end. */
const plain = (value: unknown) => (typeof value === 'string' && value.length > 1 ? value.replace(/\/+$/, '') : value);
const neverStarted = (state: unknown) =>
  migrationStopped(state) && isRecord(state) && typeof state.StartedAt === 'string' && /^0001-01-01T00:00:00(?:\.0+)?Z$/.test(state.StartedAt);

async function prepareWritableBind(root: string, relative: string, createHostPath: boolean, owner: ReturnType<typeof containerOwner>) {
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let handle = await fs.open(root, directoryFlags);
  let name = root;
  const parts = relative.split('/').filter(Boolean);
  try {
    for (const [index, part] of parts.entries()) {
      name = path.join(name, part);
      // Anchor child operations to the open parent on the Linux host.
      const child = process.platform === 'linux' ? `/proc/self/fd/${handle.fd}/${part}` : name;
      const last = index === parts.length - 1;
      let before = await fs.lstat(child).catch((error: NodeJS.ErrnoException) => {
        if (isMissing(error) && createHostPath) return null;
        throw error;
      });
      if (!before) {
        await fs.mkdir(child, { mode: 0o755 });
        await handle.sync();
        before = await fs.lstat(child);
      }
      if (!before.isDirectory() && !(last && before.isFile())) throw fail();
      const next = await fs.open(child, last ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : directoryFlags);
      const parent = handle;
      handle = next;
      await parent.close();
      const actual = await handle.stat();
      if (before.dev !== actual.dev || before.ino !== actual.ino) throw fail();
    }
    await handle.chmod(0o777);
    if (owner && parts.length && (await handle.stat()).uid === process.geteuid?.()) await handle.chown(owner.uid, owner.gid);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function isEmpty(directory: string) {
  const entries = await fs.opendir(directory);
  try {
    return (await entries.read()) === null;
  } finally {
    await entries.close();
  }
}
async function empty(directory: string) {
  if (!(await isEmpty(directory))) throw fail();
}
export async function freshInstallCandidate(directories: readonly string[]) {
  for (const directory of directories) {
    if (!absolute(directory)) throw fail();
    const before = await fs.lstat(directory).catch(absent);
    if (!before) continue;
    if (!before.isDirectory() || before.isSymbolicLink()) throw fail();
    const vacant = await isEmpty(directory);
    const after = await fs.lstat(directory);
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs) throw fail();
    if (!vacant) return false;
  }
  return true;
}
async function request(docker: Dockerode, endpoint: string, method = 'GET', options: Record<string, unknown> = {}) {
  return migrationEngineRequest(docker, endpoint, method, options, AbortSignal.timeout(30_000));
}
async function volume(docker: Dockerode, name: string) {
  if (!volumeName.test(name)) throw fail();
  try {
    const value = await request(docker, `/volumes/${name}`);
    if (
      !isRecord(value) ||
      value.Name !== name ||
      value.Driver !== 'local' ||
      !absolute(value.Mountpoint) ||
      (value.Options !== null && value.Options !== undefined && (!isRecord(value.Options) || Object.keys(value.Options).length)) ||
      (value.Labels !== null && value.Labels !== undefined && !isRecord(value.Labels)) ||
      value.Scope !== 'local'
    )
      throw fail();
    return {
      name,
      driver: value.Driver,
      mountpoint: value.Mountpoint,
      options: value.Options ?? null,
      labels: value.Labels ?? {},
      createdAt: value.CreatedAt ?? null,
    };
  } catch (error) {
    if (error instanceof MigrationEngineError && error.statusCode === 404) return null;
    throw error;
  }
}
async function volumes(docker: Dockerode) {
  const value = await request(docker, '/volumes?');
  if (!isRecord(value) || !Array.isArray(value.Volumes) || value.Volumes.length > 4096) throw fail();
  const names = value.Volumes.map((item) => {
    if (!isRecord(item) || typeof item.Name !== 'string' || !volumeName.test(item.Name)) throw fail();
    return item.Name;
  }).sort();
  if (new Set(names).size !== names.length) throw fail();
  return names;
}
type Content = { name: string; directory: boolean; bytes?: number; sha256?: string; symlink?: string };
type Input = { appUrn: AppUrn; localDirectory: string; docker: Dockerode };
async function requireVacant(docker: Dockerode, observed: Readonly<AppStorageObservation>, localDirectory: string) {
  await empty(localDirectory);
  await noForeignWriters(docker, observed, new Set(), new Set());
}
/** A live Host/directory/socket witness plus positive pre-allocation emptiness. No supplied metadata can construct it. */
export class FreshAppStorage {
  private constructor(
    private readonly witness: AppStorageWitness,
    readonly initialVolumes: string[],
    readonly storageSha256: string,
    private readonly appUrn: AppUrn,
    private readonly localDirectory: string,
  ) {}
  private static async bind(
    input: Input,
    inspect: (docker: Dockerode, observed: Readonly<AppStorageObservation>) => Promise<{ initialVolumes: string[]; storageSha256: string }>,
  ) {
    const witness = await AppStorageWitness.open(input);
    try {
      return await witness.use(async (docker, observed) => {
        if (observed.containerPath !== input.localDirectory) throw fail();
        const { initialVolumes, storageSha256 } = await inspect(docker, observed);
        if (migrationStorageHash(observed) !== storageSha256) throw fail();
        return new FreshAppStorage(witness, [...initialVolumes], storageSha256, input.appUrn, input.localDirectory);
      });
    } catch (error) {
      await witness.close();
      throw error;
    }
  }
  static async open(input: Input) {
    return FreshAppStorage.bind(input, async (docker, observed) => {
      await requireVacant(docker, observed, input.localDirectory);
      const initialVolumes = await volumes(docker);
      await empty(input.localDirectory);
      return { initialVolumes, storageSha256: migrationStorageHash(observed) };
    });
  }
  async capturePreparation() {
    return this.use(async (docker, observed) => {
      await requireVacant(docker, observed, this.localDirectory);
      return { storageSha256: this.storageSha256, initialVolumes: [...this.initialVolumes] };
    });
  }
  static async reopenPreparation(input: Input, stage: AppUpdateStage, withContext = false) {
    const state = await stage.read();
    const preparation = state.freshPreparation;
    if (
      !preparation ||
      Boolean(state.context) !== withContext ||
      (withContext && state.context?.purpose !== 'fresh-install') ||
      state.appUrn !== input.appUrn ||
      state.phase !== 'target-ready' ||
      !state.prepared ||
      state.freshInstall
    )
      throw fail();
    await stage.readTarget();
    return FreshAppStorage.bind(input, async (docker, observed) => {
      await requireVacant(docker, observed, input.localDirectory);
      return preparation;
    });
  }
  static async reopen(input: Input, stage: AppUpdateStage) {
    const { appUrn, freshInstall } = await stage.verifyFreshInstall();
    if (appUrn !== input.appUrn || !freshInstall) throw fail();
    return FreshAppStorage.bind(input, async () => freshInstall);
  }
  private get project() {
    return this.appUrn.replace(':', '_');
  }
  private async use<T>(effect: (docker: Dockerode, observed: Readonly<AppStorageObservation>) => Promise<T>) {
    return this.witness.use(async (docker, observed) => {
      if (observed.appUrn !== this.appUrn || migrationStorageHash(observed) !== this.storageSha256) throw fail();
      return effect(docker, observed);
    });
  }
  async initialize(stage: AppUpdateStage) {
    return this.use(async (docker, observed) => {
      await requireVacant(docker, observed, this.localDirectory);
      await stage.beginFreshStorage(this.storageSha256, this.initialVolumes);
    });
  }
  private async seedSnapshot(stage: AppUpdateStage, environment: ReadonlyMap<string, string>) {
    const state = await stage.read();
    const source = await stage.readTarget();
    if (!state.prepared || state.context?.purpose !== 'fresh-install') throw fail();
    const entries = state.prepared.entries
      // Databases refuse a folder that is not empty.
      .filter((row) => (row.name === 'data' || row.name.startsWith('data/')) && path.basename(row.name) !== '.gitkeep')
      .sort((a, b) => a.name.split('/').length - b.name.split('/').length || a.name.localeCompare(b.name));
    const result: { name: string; directory: boolean; link?: string; bytes?: Buffer }[] = [];
    let total = 0;
    for (const row of entries) {
      const name = row.name.endsWith('.template') && !row.directory && row.symlink === undefined ? row.name.slice(0, -9) : row.name;
      if (!absolute(path.join(this.localDirectory, name)) || !path.join(this.localDirectory, name).startsWith(`${this.localDirectory}/`))
        throw fail();
      if (row.directory) {
        result.push({ name, directory: true });
        continue;
      }
      if (row.symlink !== undefined) {
        const current = await fs.readlink(path.join(source.target, row.name));
        if (current !== row.symlink || sha256Hex(current) !== row.sha256) throw fail();
        const resolved = resolvePackageLink(state.prepared.entries, row.name);
        const selected = state.prepared.entries.find((entry) => entry.name === resolved);
        const link =
          selected?.name.startsWith('data/') && !selected.directory && selected.symlink === undefined && selected.name.endsWith('.template')
            ? path.posix.relative(path.posix.dirname(row.name), selected.name.slice(0, -9))
            : row.symlink;
        result.push({ name, directory: false, link });
        continue;
      }
      let bytes = await appUpdateStorage.readOwned(path.join(source.target, row.name), 8 * 1024 * 1024);
      if (bytes.length !== row.bytes || sha256Hex(bytes) !== row.sha256) throw fail();
      if (row.name.endsWith('.template')) {
        let value = bytes.toString('utf8');
        for (const [key, content] of environment) {
          value = value.split(`{{${key}}}`).join(content);
          if (Buffer.byteLength(value) > 8 * 1024 * 1024) throw fail();
        }
        bytes = Buffer.from(value);
      }
      total += bytes.length;
      if (total > 64 * 1024 * 1024) throw fail();
      result.push({ name, directory: false, bytes });
    }
    if (new Set(result.map(({ name }) => name)).size !== result.length) throw fail();
    await stage.readTarget();
    return result;
  }
  async seed(stage: AppUpdateStage, environment: ReadonlyMap<string, string>) {
    return this.use(async (docker, observed) => {
      await requireVacant(docker, observed, this.localDirectory);
      if (environment.get('APP_DATA_DIR') !== observed.hostPath) throw fail();
      const state = await stage.read();
      if (state.freshInstall?.phase !== 'allocating' || state.freshInstall.createAttempted || state.freshInstall.seed !== 'pending') throw fail();
      const entries = await this.seedSnapshot(stage, environment);
      await stage.beginFreshSeed();
      for (const row of entries) {
        const destination = path.join(this.localDirectory, row.name);
        if (row.directory) {
          await fs.mkdir(destination, { mode: 0o777 });
          await fs.chmod(destination, 0o777);
        } else if (row.link !== undefined) await fs.symlink(row.link, destination);
        else await createPrivateFile(destination, row.bytes ?? Buffer.alloc(0), { mode: 0o777 });
      }
      await stage.readTarget();
      await noForeignWriters(docker, observed, new Set(), new Set());
      const directories = entries.filter((row) => row.directory).map((row) => path.join(this.localDirectory, row.name));
      for (const name of [...directories.reverse(), this.localDirectory]) await syncExactDirectory(name);
      await stage.confirmFreshSeed();
    });
  }
  /** Readback before the first create never rewrites or adopts changed seed data. */
  async verifySeed(stage: AppUpdateStage, environment: ReadonlyMap<string, string>) {
    return this.use(async (docker, observed) => {
      const state = await stage.read();
      if (
        environment.get('APP_DATA_DIR') !== observed.hostPath ||
        !['intent', 'ready'].includes(state.freshInstall?.seed ?? '') ||
        state.freshInstall?.createAttempted
      )
        throw fail();
      await noForeignWriters(docker, observed, new Set(), new Set());
      const entries = await this.seedSnapshot(stage, environment);
      const actual = await appUpdateStorage.metadataState(this.localDirectory, path.join(this.localDirectory, 'app.env'));
      const expected: Content[] = [
        { name: '', directory: true },
        ...entries.map(({ name, directory, link: symlink, bytes = Buffer.alloc(0) }) => {
          const data = symlink === undefined ? bytes : Buffer.from(symlink);
          return { name, directory, bytes: data.length, sha256: sha256Hex(data), symlink };
        }),
      ];
      const env = actual.entries.find((row) => row.name === 'app.env');
      if (env) {
        if (state.phase === 'target-ready' || !state.prepared?.envSha256) throw fail();
        if (env.directory || env.symlink !== undefined || env.sha256 !== state.prepared.envSha256 || env.mode !== state.prepared.envMode)
          throw fail();
        expected.push({ name: 'app.env', directory: false, bytes: env.bytes, sha256: env.sha256 });
      }
      const content = (rows: Content[]) =>
        rows
          .map(({ name, directory, bytes, sha256, symlink }) => ({
            name,
            directory,
            ...(directory ? {} : { bytes, sha256, ...(symlink === undefined ? {} : { symlink }) }),
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
      if (canonical(content(actual.entries)) !== canonical(content(expected))) throw fail();
      await noForeignWriters(docker, observed, new Set(), new Set());
      await stage.readTarget();
      if (state.freshInstall?.seed === 'intent') await stage.confirmFreshSeed();
    });
  }
  async allocate(stage: AppUpdateStage, effective: unknown) {
    return this.use(async (docker, observed) => {
      const state = await stage.read();
      if (
        !isRecord(effective) ||
        effective.name !== this.project ||
        !isRecord(effective.services) ||
        !state.pulledImages ||
        state.freshInstall?.phase !== 'allocating' ||
        state.freshInstall.createAttempted
      )
        throw fail();
      await noForeignWriters(docker, observed, new Set(), new Set(Object.keys(state.freshInstall.allocations)));
      const declarations = isRecord(effective.volumes) ? effective.volumes : {};
      const selected = new Map<string, Record<string, unknown>>();
      for (const service of Object.values(effective.services)) {
        if (!isRecord(service) || (service.volumes !== undefined && !Array.isArray(service.volumes))) throw fail();
        for (const item of (service.volumes ?? []) as unknown[]) {
          if (!isRecord(item) || !absolute(item.target)) throw fail();
          if (item.type === 'bind') {
            if (!absolute(item.source)) throw fail();
          } else if (item.type === 'volume' && item.source !== undefined && item.read_only !== true) {
            if (typeof item.source !== 'string' || !isRecord(declarations[item.source])) throw fail();
            const declaration = declarations[item.source];
            if (!isRecord(declaration)) throw fail();
            if (
              declaration.external ||
              (declaration.driver !== undefined && declaration.driver !== 'local') ||
              (declaration.driver_opts !== undefined && (!isRecord(declaration.driver_opts) || Object.keys(declaration.driver_opts).length)) ||
              typeof declaration.name !== 'string' ||
              !volumeName.test(declaration.name)
            )
              throw fail();
            selected.set(declaration.name, declaration);
          } else if (item.type !== 'volume' && item.type !== 'tmpfs') throw fail();
        }
      }
      if (Object.keys(state.freshInstall.allocations).some((name) => !selected.has(name))) throw fail();
      for (const [name] of selected) {
        if (this.initialVolumes.includes(name) || (await volume(docker, name)))
          throw new Error(
            `The volume ${name} from an earlier install is still there and was not touched. If you do not need its data, run "docker volume rm ${name}" and install again.`,
          );
        // Journal before frozen Compose may allocate it; exact project/logical labels and absence bind the readback.
        const retained = state.freshInstall.allocations[name];
        if (retained && retained.phase !== 'create-intent') throw fail();
        if (!retained) await stage.recordFreshVolume(name, null);
      }
      await stage.readTarget();
    });
  }
  async prepared(stage: AppUpdateStage, effective: unknown) {
    return this.use(async (docker, observed) => {
      const state = await stage.read();
      const fresh = state.freshInstall;
      if (
        !fresh ||
        fresh.phase !== 'allocating' ||
        !fresh.createAttempted ||
        !state.pulledImages ||
        !isRecord(effective) ||
        !isRecord(effective.services)
      )
        throw fail();
      const activeServices = effective['x-orbis-fresh-active-services'];
      if (
        !Array.isArray(activeServices) ||
        activeServices.some((name) => typeof name !== 'string' || !Object.hasOwn(state.pulledImages?.imageIds ?? {}, name))
      )
        throw fail();
      const all = await containers(docker);
      const owned = all.filter(
        (value) => isRecord(value.Config) && isRecord(value.Config.Labels) && value.Config.Labels['com.docker.compose.project'] === this.project,
      );
      const ids = new Set<string>();
      const rows: FreshInstallState['containers'] = [];
      const ownVolumes = new Set(Object.keys(fresh.allocations));
      const umbrel = Boolean(effective['x-orbis-umbrel']);
      const writableBinds: { relative: string; createHostPath: boolean; owner: ReturnType<typeof containerOwner> }[] = [];
      for (const value of owned) {
        if (
          typeof value.Id !== 'string' ||
          !SHA256.test(value.Id) ||
          !isRecord(value.Config) ||
          !isRecord(value.Config.Labels) ||
          !neverStarted(value.State)
        )
          throw fail();
        const labels = value.Config.Labels;
        const service = labels['com.docker.compose.service'];
        if (
          typeof service !== 'string' ||
          labels['runtipi.managed'] !== 'true' ||
          labels['runtipi.appurn'] !== this.appUrn ||
          labels['io.orbis.app-update.stage'] !== stage.id ||
          state.pulledImages.imageIds[service] !== value.Image
        )
          throw fail();
        const definition = effective.services[service];
        if (!isRecord(definition) || (definition.volumes !== undefined && !Array.isArray(definition.volumes))) throw fail();
        const explicit = new Map<string, Record<string, unknown>>();
        for (const mount of (definition.volumes ?? []) as unknown[]) {
          const target = isRecord(mount) ? plain(mount.target) : undefined;
          if (!isRecord(mount) || !absolute(target) || explicit.has(target)) throw fail();
          explicit.set(target, mount);
        }
        const image = await request(docker, `/images/${value.Image}/json`);
        if (
          !isRecord(image) ||
          image.Id !== value.Image ||
          !isRecord(image.Config) ||
          (image.Config.Volumes !== null && image.Config.Volumes !== undefined && !isRecord(image.Config.Volumes))
        )
          throw fail();
        const hidden = isRecord(image.Config.Volumes) ? Object.keys(image.Config.Volumes).map((target) => String(plain(target))) : [];
        if (hidden.length > 256 || hidden.some((target) => !absolute(target))) throw fail();
        const actualMounts = mounts(value);
        for (const target of new Set([...explicit.keys(), ...hidden])) {
          if (explicit.get(target)?.type !== 'tmpfs' && !actualMounts.some((mount) => mount.target === target)) throw fail();
        }
        for (const mount of actualMounts) {
          const configured = explicit.get(mount.target);
          if (!configured && !hidden.includes(mount.target)) throw fail();
          if (configured && (configured.type !== mount.type || mount.writable !== (configured.read_only !== true))) throw fail();

          if (mount.type === 'bind') {
            if (!configured || mount.source !== plain(configured.source) || !absolute(mount.source)) throw fail();
            // Media folders and sockets are shared. They are not part of the app and stay as they are.
            if (mount.writable && within(observed.hostPath, mount.source))
              writableBinds.push({
                relative: mount.source.slice(observed.hostPath.length),
                owner: umbrel ? containerOwner(value.Config.User) : undefined,
                // Compose keeps the bind object when omitting the default true value.
                createHostPath:
                  isRecord(configured.bind) && (configured.bind.create_host_path === undefined || configured.bind.create_host_path === true),
              });
          } else if (mount.type === 'volume') {
            if (typeof mount.name !== 'string' || !volumeName.test(mount.name)) throw fail();
            if (configured?.source !== undefined) {
              if (!isRecord(effective.volumes) || typeof configured.source !== 'string') throw fail();
              const declaration = effective.volumes[configured.source];
              if (!isRecord(declaration) || declaration.name !== mount.name) throw fail();
            }
            if (!mount.writable) continue;
            if (this.initialVolumes.includes(mount.name)) throw fail();
            const actual = await volume(docker, mount.name);
            if (!actual) throw fail();
            const recorded = (await stage.read()).freshInstall?.allocations[mount.name];
            if (configured?.source !== undefined) {
              if (
                !recorded ||
                !isRecord(actual.labels) ||
                actual.labels['com.docker.compose.project'] !== this.project ||
                actual.labels['com.docker.compose.volume'] !== configured.source
              )
                throw fail();
              if (recorded.phase === 'create-intent') await stage.recordFreshVolume(mount.name, hash(actual));
              else if (recorded.sha256 !== hash(actual)) throw fail();
            } else if (recorded) {
              if (recorded.phase !== 'created' || recorded.sha256 !== hash(actual)) throw fail();
            } else {
              await stage.recordFreshVolume(mount.name, null);
              await stage.recordFreshVolume(mount.name, hash(actual));
            }
            ownVolumes.add(mount.name);
          } else if (mount.type !== 'tmpfs') throw fail();
        }
        ids.add(value.Id);
        rows.push({
          id: value.Id,
          imageId: String(value.Image),
          service,
          active: activeServices.includes(service),
          mountsSha256: hash(mounts(value)),
        });
      }
      await noForeignWriters(docker, observed, ids, ownVolumes);
      for (const { relative, createHostPath, owner } of writableBinds)
        await prepareWritableBind(this.localDirectory, relative, createHostPath, owner);
      await stage.preparedFreshStorage(rows);
    });
  }
  async verify(stage: AppUpdateStage, running: boolean) {
    return this.use(async (docker, observed) => {
      const state = await stage.read();
      const fresh = state.freshInstall;
      if (!fresh || !fresh.containers.length || fresh.storageSha256 !== this.storageSha256) throw fail();
      const own = await noForeignWriters(docker, observed, new Set(fresh.containers.map(({ id }) => id)), new Set(Object.keys(fresh.allocations)));
      const inspected = own as unknown as Dockerode.ContainerInspectInfo[];
      const awaited = awaitedHelpers(inspected.map(({ Config }) => Config?.Labels));
      const finished = new Set(running ? inspected.filter((item) => isRecord(item.State) && hasFinished(item, awaited)).map(({ Id }) => Id) : []);
      if (running && fresh.containers.every(({ id, active }) => !active || finished.has(id))) throw fail();
      for (const expected of fresh.containers) {
        const value = own.find(({ Id }) => Id === expected.id);
        if (
          !value ||
          value.Image !== expected.imageId ||
          !isRecord(value.Config) ||
          !isRecord(value.Config.Labels) ||
          value.Config.Labels['io.orbis.app-update.stage'] !== stage.id ||
          value.Config.Labels['com.docker.compose.service'] !== expected.service ||
          value.Config.Labels['runtipi.managed'] !== 'true' ||
          value.Config.Labels['runtipi.appurn'] !== this.appUrn ||
          hash(mounts(value)) !== expected.mountsSha256 ||
          !isRecord(value.State)
        )
          throw fail();
        if (expected.active && finished.has(expected.id)) continue;
        const runtime = value.State;
        if (
          running && expected.active
            ? runtime.Running !== true ||
              runtime.Paused !== false ||
              runtime.Restarting !== false ||
              runtime.Dead !== false ||
              !Number.isSafeInteger(runtime.Pid) ||
              Number(runtime.Pid) <= 0 ||
              (isRecord(runtime.Health) && runtime.Health.Status !== 'healthy')
            : !neverStarted(runtime)
        )
          throw fail();
      }
      for (const [name, recorded] of Object.entries(fresh.allocations)) {
        const actual = await volume(docker, name);
        if (!actual || recorded.phase !== 'created' || hash(actual) !== recorded.sha256) throw fail();
      }
      await stage.verifyFreshInstall();
    });
  }
  close() {
    return this.witness.close();
  }
}
