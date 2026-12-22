import { backupDatabaseCountsSchema, backupDatabaseVersion } from './backup-database-records';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type Dockerode from 'dockerode';
import dotenv from 'dotenv';
import { type } from 'arktype';
import { Client } from 'pg';
import { BackupRequirementError, privateBackupDirectory } from './backup-files';
import { backupDockerExec } from './backup-docker-exec';
import { BackupRestoreJournal } from './backup-restore-journal';
import { verifyRestoreDatabase } from './backup-restore-database';
import type { RestoreRuntime } from './backup-restore-coordinator';
import { verifyRestoreFiles } from './backup-restore-files';
import { writeRestoreEnvironment } from './backup-restore-environment';
import { deriveRestoreStorageLayout, verifyRestoreStorageMounts } from './backup-restore-storage';
import { attachVerifierDiagnostics, restoreFailureProgress, verifierDiagnosticCheck } from './backup-restore-diagnostics';
import { verifyRestoreHostIdentity, verifyPreservedTraefik } from './backup-restore-host-identity';
import type { RestoreTreeName } from './backup-restore-materialize';
import { verifyStandaloneWorkerCapability } from './backup-restore-worker-capability';
import {
  dispatchRestoreMutation,
  restoreInstallHeld,
  restoreProjectUrns,
  restoreStateBind,
  restoreStateFailure,
  withVerifiedRestoreState,
  type RestoreMutation,
  type RestoreStateIdentity,
} from './backup-restore-live-state';
import { validateAppUrn } from '@/common/helpers/app-helpers';
import type { AppUrn } from '@runtipi/common/types';

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const digest = type('string').narrow((value) => /^[a-f0-9]{64}$/.test(value));
const uuid = type('string').narrow((value) => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value));
const text = type('string > 0 & string <= 4096').narrow((value) => !/[\r\n\0]/.test(value));
const restart = type({
  '+': 'reject',
  Name: "'no' | 'always' | 'unless-stopped' | 'on-failure'",
  MaximumRetryCount: 'number.integer >= 0 & number <= 1000000',
});
const snapshot = type({ '+': 'reject', id: digest, fingerprint: digest, running: 'boolean', restart });
export const restoreDatabaseConnectionSchema = type({
  '+': 'reject',
  host: text,
  port: 'number.integer > 0 & number <= 65535',
  user: text,
  password: 'string <= 4096',
  database: text,
});
const operationSchema = type({
  '+': 'reject',
  version: '1',
  id: uuid,
  nonce: uuid,
  image: type('string').narrow((value) => /^sha256:[a-f0-9]{64}$/.test(value)),
  original: snapshot,
  candidate: snapshot,
  verifier: snapshot,
  'worker?': snapshot,
  resumeApps: type({
    '+': 'reject',
    id: 'number.integer > 0',
    appUrn: type('string <= 512').narrow((value) => /^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$/.test(value)),
  })
    .array()
    .narrow(
      (items) =>
        items.length <= 1024 &&
        new Set(items.map((item) => item.id)).size === items.length &&
        new Set(items.map((item) => item.appUrn)).size === items.length,
    ),
  apps: type({ '+': 'reject', container: snapshot, project: type('string').narrow((value) => /^[a-zA-Z0-9_-]{1,255}$/.test(value)) })
    .array()
    .narrow((items) => items.length <= 1024),
  queue: type({ '+': 'reject', host: 'string <= 4096', username: 'string <= 4096', password: 'string <= 4096' }),
  database: type({
    '+': 'reject',
    connection: restoreDatabaseConnectionSchema,
    owner: type({ '+': 'reject', name: text, oid: 'number.integer > 0', marker: text }),
    counts: backupDatabaseCountsSchema,
    'migrationSha256?': digest,
  }).narrow((value) => (backupDatabaseVersion(value.counts) === 2) === Boolean(value.migrationSha256)),
  originalEnvSha256: digest,
  incomingEnvSha256: digest,
  'hostIdentity?': type({ '+': 'reject', bytes: 'number.integer > 0 & number <= 67108864', sha256: digest }),
  'preservedTraefik?': '1',
  files: type({
    '+': 'reject',
    bytes: 'number.integer >= 0 & number <= 67108864',
    sha256: digest,
    files: 'number.integer >= 0',
    directories: 'number.integer >= 0',
  }),
});
export type RestoreOperation = typeof operationSchema.infer;
export const restoreRuntimeIdentitySchema = operationSchema.pick(
  'version',
  'id',
  'nonce',
  'image',
  'original',
  'candidate',
  'verifier',
  'worker',
  'apps',
  'queue',
);
export type RestoreRuntimeIdentity = typeof restoreRuntimeIdentitySchema.infer;
type Snapshot = typeof snapshot.infer;
const failed = (runtimeCheck = 'runtime') =>
  Object.assign(new BackupRequirementError('The restore runtime could not be verified. Keep apps stopped and retry recovery.'), { runtimeCheck });

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, child]) => child !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
}
export function snapshotRestoreContainer(container: Dockerode.ContainerInspectInfo): Snapshot {
  const { RestartPolicy: _restart, ...host } = container.HostConfig;
  const byDestination = (a: { Destination: string }, b: { Destination: string }) =>
    a.Destination < b.Destination ? -1 : a.Destination > b.Destination ? 1 : 0;
  const fingerprint = hash(
    JSON.stringify(
      canonical({
        id: container.Id,
        name: container.Name,
        image: container.Image,
        config: container.Config,
        host: { ...host, OomKillDisable: host.OomKillDisable === true },
        mounts: [...container.Mounts].sort(byDestination),
        // Docker leaves endpoint IDs empty until start; network membership is stable across start/stop.
        networks: Object.keys(container.NetworkSettings.Networks).sort(),
      }),
    ),
  );
  return {
    id: container.Id,
    fingerprint,
    running: container.State.Running,
    restart: {
      Name: (container.HostConfig.RestartPolicy?.Name || 'no') as Snapshot['restart']['Name'],
      MaximumRetryCount: container.HostConfig.RestartPolicy?.MaximumRetryCount ?? 0,
    },
  };
}

// Only the root-confirmed commit-finish phase permits these exact rename transitions.
export function snapshotRetainedRole(
  container: Dockerode.ContainerInspectInfo,
  restoreId: string,
  role: 'original' | 'candidate',
  committed: boolean,
) {
  if (!committed) return snapshotRestoreContainer(container);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(restoreId)) throw failed('retained-rename');
  const actual = role === 'original' ? `/orbis-retained-${restoreId}-previous` : '/runtipi';
  const previous = role === 'original' ? '/runtipi' : `/orbis-retained-${restoreId}-candidate`;
  if (container.Name !== actual) throw failed('retained-rename');
  return snapshotRestoreContainer({ ...container, Name: previous });
}

export function verifyRestoreVerifierMounts(
  original: Dockerode.ContainerInspectInfo,
  verifier: Dockerode.ContainerInspectInfo,
  preserveLiveProxy = false,
  retainedProvisional = false,
) {
  try {
    verifyRestoreStorageMounts(original.Mounts, verifier.Mounts, 'verifier', preserveLiveProxy, retainedProvisional);
  } catch {
    throw failed('verifier-mounts');
  }
}

async function readOwned(file: string, maximum = 1024 * 1024) {
  const input = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > maximum || (process.getuid && stat.uid !== process.getuid()))
      throw failed();
    return await input.readFile();
  } finally {
    await input.close();
  }
}
async function syncDirectory(directory: string) {
  const handle = await fs.open(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function checkRestoreIdentity(journal: BackupRestoreJournal, value: RestoreRuntimeIdentity) {
  const state = await journal.refresh();
  if (
    value.id !== state.id ||
    value.nonce !== state.nonce ||
    value.original.id !== state.originalController ||
    value.candidate.id !== state.candidateController ||
    value.verifier.id !== state.verifierController ||
    (value.worker && value.worker.id !== state.worker)
  )
    throw failed();
  const ids = [state.worker, value.original.id, value.candidate.id, value.verifier.id, ...value.apps.map((app) => app.container.id)];
  const restartingOriginal = value.original.id === value.candidate.id;
  if (
    new Set(ids).size !== ids.length - (restartingOriginal ? 1 : 0) ||
    (restartingOriginal && JSON.stringify(canonical(value.original)) !== JSON.stringify(canonical(value.candidate)))
  )
    throw failed();
  return value;
}

export async function validateRestoreIdentity(journal: BackupRestoreJournal, input: unknown) {
  const value = restoreRuntimeIdentitySchema(input);
  if (value instanceof type.errors) throw failed();
  return checkRestoreIdentity(journal, value);
}

async function validateRestoreOperation(journal: BackupRestoreJournal, input: unknown) {
  const value = operationSchema(input);
  if (value instanceof type.errors) throw failed();
  if (value.preservedTraefik === 1 && !value.hostIdentity) throw failed();
  await checkRestoreIdentity(journal, value);
  return value;
}

export function restoreRootPlanMatchesPolicy(name: string, input: unknown, preservedTraefik: boolean) {
  if (!input || typeof input !== 'object') return false;
  const value = input as { version?: unknown; mode?: unknown; incoming?: unknown; previous?: unknown; staging?: unknown };
  if (name !== 'traefik' || !preservedTraefik) return value.version === 1 && !('mode' in value) && !('staging' in value);
  if (
    value.version !== 2 ||
    value.mode !== 'preserve' ||
    !Array.isArray(value.incoming) ||
    value.incoming.length ||
    !Array.isArray(value.previous) ||
    value.previous.length
  )
    return false;
  const staging = value.staging as { device?: unknown; inode?: unknown } | undefined;
  return (
    !!staging &&
    Object.keys(staging).length === 2 &&
    typeof staging.device === 'string' &&
    /^[0-9]{1,32}$/.test(staging.device) &&
    typeof staging.inode === 'string' &&
    /^[0-9]{1,32}$/.test(staging.inode)
  );
}

export async function readRestoreOperation(journal: BackupRestoreJournal, expectedSha256?: string) {
  await privateBackupDirectory(journal.directory);
  const bytes = await readOwned(path.join(journal.directory, 'runtime.json'));
  if (expectedSha256 !== undefined && (!/^[a-f0-9]{64}$/.test(expectedSha256) || createHash('sha256').update(bytes).digest('hex') !== expectedSha256))
    throw failed('operation-integrity');
  return validateRestoreOperation(journal, JSON.parse(bytes.toString('utf8')));
}

export async function writeRestoreOperation(journal: BackupRestoreJournal, operation: RestoreOperation) {
  await privateBackupDirectory(journal.directory);
  if (!['staging', 'preparing'].includes((await journal.refresh()).phase)) throw failed('preparation-phase');
  const value = await validateRestoreOperation(journal, operation);
  const temporary = path.join(journal.directory, `.${randomUUID()}.runtime`);
  try {
    const file = await fs.open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.link(temporary, path.join(journal.directory, 'runtime.json'));
    await fs.rm(temporary);
    await syncDirectory(journal.directory);
    return await readRestoreOperation(journal);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export class BackupRestoreDockerRuntime implements RestoreRuntime {
  private readonly data: string;
  private readonly cache: string;
  private effectWorker?: Snapshot;
  constructor(
    private readonly docker: Dockerode,
    private readonly journal: BackupRestoreJournal,
    private readonly operation: RestoreOperation | RestoreRuntimeIdentity,
    private readonly roots = { data: '/data', appData: '/app-data', cache: '/cache' },
    private readonly retained?: {
      targetImage: string;
      committed?: boolean;
      preserveLiveProxy?: boolean;
      verifyWorker: (original: Dockerode.ContainerInspectInfo, worker: Dockerode.ContainerInspectInfo) => Promise<void>;
    },
  ) {
    if (retained && !/^sha256:[a-f0-9]{64}$/.test(retained.targetImage)) throw failed('retained-target');
    this.data = roots.data;
    this.cache = roots.cache;
  }
  private preparedOperation(): RestoreOperation {
    if (!('database' in this.operation)) throw failed('not-prepared');
    return this.operation;
  }
  private async owned(record: Snapshot) {
    const inspect = await this.docker.getContainer(record.id).inspect();
    const role = this.retained?.committed
      ? record.id === this.operation.original.id
        ? 'original'
        : record.id === this.operation.candidate.id
          ? 'candidate'
          : undefined
      : undefined;
    const snapshot = role ? snapshotRetainedRole(inspect, this.operation.id, role, true) : snapshotRestoreContainer(inspect);
    if (snapshot.fingerprint !== record.fingerprint) throw failed('container-snapshot');
    const policy = inspect.HostConfig.RestartPolicy ?? { Name: 'no', MaximumRetryCount: 0 };
    if (
      (this.journal.state.phase === 'staging' ||
        (record.id === this.journal.state.worker && !['completed', 'rolled-back', 'discarded'].includes(this.journal.state.phase))) &&
      (policy.Name !== record.restart.Name || (policy.MaximumRetryCount ?? 0) !== record.restart.MaximumRetryCount)
    )
      throw failed('initial-restart-policy');
    const activePolicy =
      record.id === this.operation.candidate.id && this.journal.state.decision === 'commit' ? this.operation.original.restart : record.restart;
    if (policy.Name !== 'no' && (policy.Name !== activePolicy.Name || (policy.MaximumRetryCount ?? 0) !== activePolicy.MaximumRetryCount))
      throw failed('restart-policy');
    return inspect;
  }
  private async role(record: Snapshot, role: 'candidate' | 'verifier') {
    const inspect = await this.owned(record);
    const labels = inspect.Config.Labels;
    const env = new Map(
      (inspect.Config.Env ?? []).map((entry) => {
        const split = entry.indexOf('=');
        return [entry.slice(0, split), entry.slice(split + 1)];
      }),
    );
    // Restarting the original container preserves Compose ownership, proxy labels and network aliases for later OTA updates.
    const restartingOriginal = role === 'candidate' && record.id === this.operation.original.id;
    if (
      inspect.Image !== (this.retained ? this.retained.targetImage : this.operation.image) ||
      (!restartingOriginal &&
        (labels?.['io.orbis.restore'] !== this.operation.id ||
          labels['io.orbis.restore.nonce'] !== this.operation.nonce ||
          labels['io.orbis.restore.role'] !== role)) ||
      (role === 'verifier'
        ? env.get('ORBIS_INSTALLER_TRANSACTION') !== this.operation.id || env.get('ORBIS_INSTALLER_PHASE') !== 'hold'
        : env.has('ORBIS_INSTALLER_TRANSACTION') || env.has('ORBIS_INSTALLER_PHASE'))
    )
      throw failed();
    return inspect;
  }
  async verifyWorker(hostname: string, options: { preparing?: boolean; retainedProvisional?: boolean } = {}) {
    const worker = await this.inspectVerifiedWorker(hostname, options);
    if (!options.retainedProvisional) this.effectWorker = snapshotRestoreContainer(worker);
    return worker.Id;
  }
  async inspectVerifiedWorker(hostname: string, options: { preparing?: boolean; retainedProvisional?: boolean } = {}) {
    const state = await this.journal.refresh();
    const worker = await this.docker.getContainer(hostname).inspect();
    if (
      worker.Id !== state.worker ||
      worker.Image !== this.operation.image ||
      worker.Config.Labels?.['io.orbis.restore'] !== state.id ||
      worker.Config.Labels?.['io.orbis.restore.nonce'] !== state.nonce ||
      worker.Config.Labels?.['io.orbis.restore.role'] !== 'worker'
    )
      throw failed('worker-identity');
    if (this.operation.worker) await this.owned(this.operation.worker);
    const original = await this.owned(this.operation.original);
    if (original.Image !== this.operation.image) throw failed('original-image');
    const candidate = await this.role(this.operation.candidate, 'candidate');
    const verifier = await this.role(this.operation.verifier, 'verifier');
    if (
      options.retainedProvisional &&
      (!options.preparing ||
        this.retained ||
        state.phase !== 'staging' ||
        state.decision !== null ||
        [worker, verifier].some(
          (container) =>
            container.State.Running ||
            container.State.Restarting ||
            container.State.Paused ||
            container.RestartCount !== 0 ||
            !(Date.parse(container.State.StartedAt) <= 0) ||
            container.HostConfig.RestartPolicy?.Name !== 'no',
        ))
    )
      throw failed('retained-provisional-state');
    if (
      JSON.stringify(canonical(original.HostConfig.PortBindings ?? {})) !== JSON.stringify(canonical(candidate.HostConfig.PortBindings ?? {})) ||
      original.HostConfig.NetworkMode !== candidate.HostConfig.NetworkMode ||
      candidate.HostConfig.Privileged !== original.HostConfig.Privileged
    )
      throw failed('candidate-network');
    if (Object.keys(verifier.HostConfig.PortBindings ?? {}).length || verifier.HostConfig.NetworkMode === 'host' || verifier.HostConfig.Privileged)
      throw failed('verifier-network');
    if ([original, candidate, verifier].some((container) => container.HostConfig.AutoRemove)) throw failed('container-auto-remove');
    const mountIdentity = (mounts: Dockerode.ContainerInspectInfo['Mounts']) =>
      mounts
        .map((mount) => ({ type: mount.Type, source: mount.Source, destination: mount.Destination, rw: mount.RW }))
        .sort((a, b) => (a.destination < b.destination ? -1 : a.destination > b.destination ? 1 : 0));
    if (JSON.stringify(mountIdentity(original.Mounts)) !== JSON.stringify(mountIdentity(candidate.Mounts))) throw failed('candidate-mounts');
    try {
      if (this.retained) await this.retained.verifyWorker(original, worker);
      else verifyRestoreStorageMounts(original.Mounts, worker.Mounts, 'worker', !state.roots.includes('traefik'), options.retainedProvisional);
    } catch {
      throw failed('worker-mounts');
    }
    if (
      !worker.HostConfig.ReadonlyRootfs ||
      worker.HostConfig.Privileged ||
      worker.HostConfig.AutoRemove ||
      Object.keys(worker.HostConfig.PortBindings ?? {}).length ||
      worker.HostConfig.NetworkMode === 'host' ||
      worker.HostConfig.PidMode === 'host' ||
      worker.HostConfig.Devices?.length ||
      worker.HostConfig.DeviceRequests?.length
    )
      throw failed('worker-sandbox');
    if (options.preparing) {
      if (!['staging', 'preparing', 'discarded'].includes(state.phase)) throw failed('preparation-phase');
    } else await this.fileRoots();
    if (!verifier.HostConfig.ReadonlyRootfs) throw failed('verifier-filesystem');
    verifyRestoreVerifierMounts(original, verifier, !state.roots.includes('traefik'), options.retainedProvisional);
    if (verifier.HostConfig.Devices?.length || verifier.HostConfig.DeviceRequests?.length || verifier.HostConfig.PidMode === 'host')
      throw failed('verifier-devices');
    // Retained admission has a separate Root gate. The provisional definition
    // checked above is only ever used for an inert staging handoff.
    if (this.retained || options.retainedProvisional) return worker;
    return verifyStandaloneWorkerCapability(this.docker, worker, { ...state, image: this.operation.image });
  }
  private async fileRoots() {
    const roots: Record<string, string> = {};
    for (const name of this.journal.state.roots) {
      const target =
        name === 'app-data'
          ? this.roots.appData
          : ['state', 'apps', 'repos', 'media', 'user-config', 'traefik'].includes(name)
            ? path.join(this.data, name)
            : undefined;
      const value = JSON.parse((await readOwned(path.join(this.journal.rootJournal(name), 'swap.json'), 64 * 1024 * 1024)).toString('utf8'));
      if (
        !target ||
        value.root !== target ||
        value.id !== this.operation.id ||
        !restoreRootPlanMatchesPolicy(name, value, 'preservedTraefik' in this.operation && this.operation.preservedTraefik === 1)
      )
        throw failed();
      roots[name] = target;
    }
    if (this.retained?.preserveLiveProxy) {
      if (this.journal.state.roots.includes('traefik')) throw failed('host-identity-changed');
      roots.traefik = path.join(this.data, 'traefik');
    }
    return roots;
  }
  private async preservedTraefik(signal: AbortSignal) {
    const operation = this.preparedOperation();
    if (operation.preservedTraefik !== 1) return;
    if (!operation.hostIdentity) throw failed('host-identity-required');
    try {
      await verifyPreservedTraefik({
        directory: path.join(this.journal.directory, 'host-identity'),
        id: operation.id,
        seal: operation.hostIdentity,
        roots: (await this.fileRoots()) as Record<RestoreTreeName, string>,
        signal,
      });
    } catch {
      throw failed('host-identity-changed');
    }
  }
  private async stop(record: Snapshot, signal: AbortSignal) {
    signal.throwIfAborted();
    const container = this.docker.getContainer(record.id);
    const inspect = await this.owned(record);
    if (inspect.State.Paused) throw failed();
    await container.update({ RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } });
    if (inspect.State.Running || inspect.State.Restarting) await container.stop({ t: 30 });
    const stopped = await this.owned(record);
    if (stopped.State.Running || stopped.State.Restarting || stopped.State.Paused) throw failed();
    signal.throwIfAborted();
  }
  private async idleQueues() {
    if (!('database' in this.operation)) return;
    const conn = this.operation.database.connection;
    const client = new Client({
      host: conn.host,
      port: conn.port,
      user: conn.user,
      password: conn.password,
      database: conn.database,
      connectionTimeoutMillis: 10_000,
    });
    try {
      await client.connect();
      const exists = await client.query<{ present: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'orbis_queue_jobs') AS present",
      );
      if (exists.rows[0]?.present === false) return;
      if (exists.rows[0]?.present !== true) throw failed();
      const active = await client.query("SELECT 1 FROM public.orbis_queue_jobs WHERE status IN ('pending', 'processing') LIMIT 1");
      if (active.rows.length) throw failed();
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  async preflightWriters() {
    await this.noOtherWriters(true);
  }
  private async noOtherWriters(allowKnownRunning = false) {
    const original = await this.owned(this.operation.original);
    const layout = deriveRestoreStorageLayout(original.Mounts, !this.journal.state.roots.includes('traefik'));
    const sources = [...Object.values(layout.roots), layout.environment, layout.cache];
    const known = new Set([
      this.journal.state.worker,
      this.operation.original.id,
      this.operation.candidate.id,
      this.operation.verifier.id,
      ...this.operation.apps.map((app) => app.container.id),
    ]);
    const allowedRunning = new Set([this.operation.original.id, this.operation.candidate.id, ...this.operation.apps.map((app) => app.container.id)]);
    for (const current of await this.docker.listContainers({ all: true })) {
      if (current.Id === this.journal.state.worker) continue;
      const inspect = await this.docker.getContainer(current.Id).inspect();
      const overlap = inspect.Mounts.some(
        (item) =>
          item.RW &&
          item.Type === 'bind' &&
          sources.some((source) => item.Source === source || item.Source.startsWith(`${source}/`) || source.startsWith(`${item.Source}/`)),
      );
      const active = inspect.State.Running || inspect.State.Restarting || inspect.State.Paused;
      if (overlap && (!known.has(inspect.Id) || (active && (!allowKnownRunning || !allowedRunning.has(inspect.Id))))) throw failed('other-writer');
    }
  }
  async stopWriters(signal: AbortSignal) {
    await this.stop(this.operation.verifier, signal);
    await this.stop(this.operation.candidate, signal);
    await this.stop(this.operation.original, signal);
    for (const app of this.operation.apps) await this.stop(app.container, signal);
    await this.noOtherWriters();
    if (this.journal.state.phase !== 'rolling-back') await this.idleQueues();
    if (this.journal.state.phase === 'quiescing') {
      if (!('hostIdentity' in this.operation) || !this.operation.hostIdentity) throw failed('host-identity-required');
      if (!('preservedTraefik' in this.operation) || this.operation.preservedTraefik !== 1) throw failed('host-identity-required');
      try {
        await verifyRestoreHostIdentity({
          directory: path.join(this.journal.directory, 'host-identity'),
          id: this.operation.id,
          seal: this.operation.hostIdentity,
          roots: (await this.fileRoots()) as Record<RestoreTreeName, string>,
          signal,
        });
        await this.preservedTraefik(signal);
      } catch {
        throw failed('host-identity-changed');
      }
    }
  }
  private async clearCache() {
    if ((await fs.realpath(this.cache)) !== path.resolve(this.cache)) throw failed();
    for (const name of ['cache.sqlite', 'cache.sqlite-wal', 'cache.sqlite-shm', 'cache.sqlite-journal']) {
      const file = path.join(this.cache, name);
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw failed();
      await fs.rm(file);
    }
    await syncDirectory(this.cache);
  }
  private async environment(kind: 'original' | 'incoming') {
    const operation = this.preparedOperation();
    const bytes = await readOwned(path.join(this.journal.directory, `${kind}.env`));
    const expected = kind === 'original' ? operation.originalEnvSha256 : operation.incomingEnvSha256;
    if (hash(bytes) !== expected) throw failed();
    const env = dotenv.parse(bytes);
    const db = operation.database;
    if (
      env.POSTGRES_HOST !== db.connection.host ||
      env.POSTGRES_USERNAME !== db.connection.user ||
      env.POSTGRES_PASSWORD !== db.connection.password ||
      Number(env.POSTGRES_PORT ?? 5432) !== db.connection.port ||
      env.POSTGRES_DBNAME !== (kind === 'original' ? db.connection.database : db.owner.name)
    )
      throw failed();
    return bytes;
  }
  private async setEnvironment(kind: 'original' | 'incoming') {
    const state = await this.journal.refresh();
    const allowed = kind === 'incoming' ? ['promoting', 'verifying', 'committing', 'completed'] : ['rolling-back', 'rolled-back'];
    if (!allowed.includes(state.phase)) throw failed('environment-phase');
    const [original, incoming] = await Promise.all([this.environment('original'), this.environment('incoming')]);
    await writeRestoreEnvironment({
      file: path.join(this.data, '.env'),
      journal: path.join(this.journal.directory, 'environment-pointer.json'),
      id: state.id,
      nonce: state.nonce,
      original,
      incoming,
      target: kind,
    });
  }
  async installDatabasePointer(signal: AbortSignal) {
    signal.throwIfAborted();
    await this.idleQueues();
    await this.clearCache();
    await this.setEnvironment('incoming');
  }
  private async health(record: Snapshot, phase: 'hold' | 'resume' | 'normal', signal: AbortSignal) {
    const deadline = Date.now() + (phase === 'resume' ? 20 * 60_000 : 90_000);
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const inspect = await this.owned(record);
      if (!inspect.State.Running || inspect.State.Restarting || inspect.State.Paused) throw failed(phase === 'hold' ? 'verifier-exited' : 'runtime');
      let output = '';
      try {
        await backupDockerExec({
          container: this.docker.getContainer(record.id),
          signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
          maxOutputBytes: 8192,
          command: [
            'node',
            '--input-type=module',
            '-e',
            "const h=await fetch('http://127.0.0.1:3000/api/health',{signal:AbortSignal.timeout(1500)});if(!h.ok)process.exit(2);const r=await fetch('http://127.0.0.1:3000/api/installation/status',{signal:AbortSignal.timeout(1500)});if(!r.ok)process.exit(3);console.log(JSON.stringify(await r.json()));",
          ],
          stdout: async (chunk) => {
            output += chunk.toString('utf8');
          },
        });
        const status = JSON.parse(output);
        if (
          status.schema !== 'orbis.installation-state.v1' ||
          status.phase !== phase ||
          status.transactionId !== (phase === 'normal' ? null : this.operation.id)
        )
          throw failed();
        return;
      } catch {
        signal.throwIfAborted();
      }
      await delay(500, undefined, { signal });
    }
    throw failed(phase === 'hold' ? 'verifier-health' : 'runtime');
  }
  async verify(signal: AbortSignal) {
    const operation = this.preparedOperation();
    const roots = await this.fileRoots();
    if (this.retained?.preserveLiveProxy) delete roots.traefik;
    const files = {
      ledger: path.join(this.journal.directory, 'applied-files.ndjson'),
      expected: operation.files,
      roots,
      signal,
    };
    await verifyRestoreFiles(files);
    await this.preservedTraefik(signal);
    await verifyRestoreDatabase({ id: operation.id, nonce: operation.nonce, ...operation.database, signal });
    await this.role(this.operation.verifier, 'verifier');
    const before = hash(await readOwned(path.join(this.data, '.env')));
    const container = this.docker.getContainer(this.operation.verifier.id);
    let diagnostics: Awaited<ReturnType<typeof attachVerifierDiagnostics>>;
    try {
      diagnostics = await attachVerifierDiagnostics(container, signal);
    } catch {
      signal.throwIfAborted();
      throw failed('verifier-diagnostics');
    }
    try {
      await container.start();
      await this.health(this.operation.verifier, 'hold', signal);
    } catch (error) {
      signal.throwIfAborted();
      const marker = await diagnostics.finish();
      throw failed(marker ? verifierDiagnosticCheck(marker) : (restoreFailureProgress(error, '').check ?? 'verifier-startup-failed'));
    } finally {
      diagnostics.close();
      await this.stop(this.operation.verifier, new AbortController().signal);
    }
    if (hash(await readOwned(path.join(this.data, '.env'))) !== before) throw failed();
    await this.idleQueues();
    await verifyRestoreDatabase({ id: operation.id, nonce: operation.nonce, ...operation.database, signal });
    await verifyRestoreFiles(files);
    await this.preservedTraefik(signal);
  }
  private async requireLocalResumeEngine() {
    // docker-modem resolves its default Unix endpoint lazily.
    const modem = this.docker.modem as { getSocketPath?: () => Promise<string> };
    if ((await modem?.getSocketPath?.()) !== '/var/run/docker.sock') throw restoreStateFailure();
  }

  private readonly discardedStateIdentity: RestoreStateIdentity = {};

  private async workerResumeEffect(
    direction: 'commit' | 'rollback',
    urns: readonly AppUrn[],
    inspectTarget: () => Promise<Dockerode.ContainerInspectInfo>,
    plan: (current: Dockerode.ContainerInspectInfo, held: boolean) => RestoreMutation | undefined,
  ) {
    const recorded = this.effectWorker;
    if (!recorded) throw restoreStateFailure();
    await this.requireLocalResumeEngine();
    const state = await this.journal.refresh();
    if (
      state.decision !== direction ||
      (direction === 'commit' ? state.phase !== 'committing' : !['discarded', 'rolled-back'].includes(state.phase)) ||
      state.worker !== recorded.id ||
      state.id !== this.operation.id ||
      state.nonce !== this.operation.nonce
    )
      throw restoreStateFailure();
    const original = await this.owned(this.operation.original);
    const worker = await this.owned(recorded);
    // Observe the target's state and policy after the other Engine reads.
    const target = await inspectTarget();
    const mount = restoreStateBind(worker);
    if (
      worker.Image !== this.operation.image ||
      !worker.State.Running ||
      worker.State.Restarting ||
      worker.State.Paused ||
      worker.State.Dead ||
      worker.HostConfig.RestartPolicy?.Name !== 'no' ||
      target.State.Restarting ||
      target.State.Paused ||
      target.State.Dead ||
      restoreStateBind(original).source !== mount.source ||
      (direction === 'commit' && restoreStateBind(target).source !== mount.source)
    )
      throw restoreStateFailure();
    const verify = <T>(effect: (held: boolean) => T) =>
      withVerifiedRestoreState({
        data: this.data,
        journal: this.journal,
        state,
        mount: mount.target,
        urns,
        unpreparedIdentity: state.phase === 'discarded' && !('database' in this.operation) ? this.discardedStateIdentity : undefined,
        effect,
      });
    const mutation = verify((held) => plan(target, held));
    if (mutation !== undefined) {
      await dispatchRestoreMutation(this.docker, target.Id, mutation, (dispatch) =>
        verify((held) => {
          if (plan(target, held) !== mutation) throw restoreStateFailure();
          dispatch();
        }),
      );
    }
    return mutation;
  }

  private async startForResume(direction: 'commit' | 'rollback', urns: readonly AppUrn[], inspect: () => Promise<Dockerode.ContainerInspectInfo>) {
    const disabled = { Name: 'no', MaximumRetryCount: 0 };
    const isDisabled = (current: Dockerode.ContainerInspectInfo) => {
      const policy = current.HostConfig.RestartPolicy;
      return (policy?.Name || 'no') === disabled.Name && (policy?.MaximumRetryCount ?? 0) === disabled.MaximumRetryCount;
    };
    const mutation = await this.workerResumeEffect(direction, urns, inspect, (current, held) => {
      if (held) throw restoreInstallHeld();
      if (current.State.Running) return;
      return isDisabled(current) ? 'start' : disabled;
    });
    if (mutation === disabled) {
      await this.workerResumeEffect(direction, urns, inspect, (current, held) => {
        if (held) throw restoreInstallHeld();
        if (!isDisabled(current)) throw restoreStateFailure();
        if (!current.State.Running) return 'start';
      });
    }
  }

  async candidateAppEffect<T>(hostname: string, urn: AppUrn, effect: () => T) {
    const operation = this.preparedOperation();
    await this.requireLocalResumeEngine();
    const state = await this.journal.refresh();
    if (
      this.retained ||
      state.phase !== 'committing' ||
      state.decision !== 'commit' ||
      !operation.worker ||
      !operation.resumeApps.some((selected) => selected.appUrn === urn)
    )
      throw restoreStateFailure();
    const self = await this.docker.getContainer(hostname).inspect();
    const candidate = await this.role(operation.candidate, 'candidate');
    const original = await this.owned(operation.original);
    const worker = await this.owned(operation.worker);
    const mount = restoreStateBind(candidate);
    if (
      self.Id !== state.candidateController ||
      candidate.Id !== self.Id ||
      !candidate.State.Running ||
      candidate.State.Restarting ||
      candidate.State.Paused ||
      candidate.State.Dead ||
      worker.Id !== state.worker ||
      worker.Image !== operation.image ||
      !worker.State.Running ||
      worker.State.Restarting ||
      worker.State.Paused ||
      worker.State.Dead ||
      worker.HostConfig.RestartPolicy?.Name !== 'no' ||
      restoreStateBind(original).source !== mount.source ||
      restoreStateBind(worker).source !== mount.source
    )
      throw restoreStateFailure();
    return withVerifiedRestoreState({
      data: this.data,
      journal: this.journal,
      state,
      mount: mount.target,
      standaloneCandidate: true,
      urns: [urn],
      effect: (held) => {
        if (held) throw restoreInstallHeld();
        return effect();
      },
    });
  }

  async activate() {
    const operation = this.preparedOperation();
    await this.preservedTraefik(new AbortController().signal);
    const inspect = () => this.role(operation.candidate, 'candidate');
    const current = await inspect();
    if (!current.State.Running) await this.clearCache();
    const urns = operation.resumeApps.map(({ appUrn }) => validateAppUrn(appUrn));
    await this.startForResume('commit', urns, inspect);
    await this.health(operation.candidate, 'resume', AbortSignal.timeout(20 * 60_000));
    await this.preservedTraefik(new AbortController().signal);
    await this.workerResumeEffect('commit', urns, inspect, (candidate, held) => {
      if (held || !candidate.State.Running) throw held ? restoreInstallHeld() : restoreStateFailure();
      return operation.original.restart;
    });
  }
  async restoreDatabasePointer() {
    await this.setEnvironment('original');
    await this.clearCache();
  }
  async resumeOriginal() {
    const original = this.operation.original;
    const runningUrns = this.operation.apps.filter((app) => app.container.running).flatMap((app) => restoreProjectUrns(app.project));
    const inspectOriginal = () => this.owned(original);
    const requireClear = (held: boolean) => {
      if (held) throw restoreInstallHeld();
    };
    // Check the recorded running set before beginning rollback replay. Each
    // dispatch below still has to prove its own current state.
    await this.workerResumeEffect('rollback', runningUrns, inspectOriginal, (_current, held) => {
      requireClear(held);
      return undefined;
    });
    for (const { container: record, project } of this.operation.apps) {
      const urns = restoreProjectUrns(project);
      const inspect = async () => {
        const current = await this.owned(record);
        if (current.Config.Labels?.['com.docker.compose.project'] !== project || (!record.running && current.State.Running))
          throw restoreStateFailure();
        return current;
      };
      if (record.running) await this.startForResume('rollback', urns, inspect);
      await this.workerResumeEffect('rollback', urns, inspect, (current, held) => {
        if (held && !record.running && current.HostConfig.RestartPolicy?.Name === 'no') return;
        requireClear(held);
        if (record.running && !current.State.Running) throw restoreStateFailure();
        return record.restart;
      });
    }
    if (original.running) await this.startForResume('rollback', runningUrns, inspectOriginal);
    await this.workerResumeEffect('rollback', runningUrns, inspectOriginal, (current, held) => {
      requireClear(held);
      if (original.running && !current.State.Running) throw restoreStateFailure();
      return original.restart;
    });
    await this.health(original, 'normal', AbortSignal.timeout(120_000));
  }
}
