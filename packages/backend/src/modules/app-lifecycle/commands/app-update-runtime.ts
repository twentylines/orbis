import { sameJson, sha256Hex, isRecord } from '@/common/values';
import type Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import type { AppUpdateStage } from '../../docker/app-update-stage';
import type { AppUpdateContext } from '../../docker/app-update-stage';
import { awaitedHelpers, hasFinished } from '../../docker/finished-containers';
import { migrationEngineRequest } from '../../docker/app-migration-engine';
const recovery = () => new Error('The app update runtime could not be verified. Its saved files and any new writes were kept.');

export async function inspectContainers<T>(listed: { Id: string }[], inspect: (id: string) => Promise<T>) {
  const values: T[] = [];
  for (let index = 0; index < listed.length; index += 4) {
    const results = await Promise.allSettled(listed.slice(index, index + 4).map(({ Id }) => inspect(Id)));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      values.push(result.value);
    }
  }
  return values;
}

export async function currentContainers(docker: Dockerode, appUrn: AppUrn) {
  const project = appUrn.replace(':', '_');
  const signal = AbortSignal.timeout(30_000);
  const listed = await migrationEngineRequest(
    docker,
    '/containers/json?',
    'GET',
    { all: true, filters: JSON.stringify({ label: [`com.docker.compose.project=${project}`] }) },
    signal,
  );
  if (
    !Array.isArray(listed) ||
    listed.length > 256 ||
    listed.some((item) => !isRecord(item) || typeof item.Id !== 'string') ||
    new Set(listed.map(({ Id }) => Id)).size !== listed.length
  )
    throw recovery();
  const values = await inspectContainers(listed, async (Id) => {
    if (!/^[a-f0-9]{64}$/.test(Id)) throw recovery();
    const raw = await migrationEngineRequest(docker, `/containers/${Id}/json`, 'GET', {}, signal);
    if (
      !isRecord(raw) ||
      Buffer.byteLength(JSON.stringify(raw)) > 2 * 1024 * 1024 ||
      !isRecord(raw.Config) ||
      !isRecord(raw.Config.Labels) ||
      !isRecord(raw.State)
    )
      throw recovery();
    const value = raw as unknown as Container;
    const labels = value.Config?.Labels;
    if (
      value.Id !== Id ||
      !labels ||
      labels['runtipi.managed'] !== 'true' ||
      labels['runtipi.appurn'] !== appUrn ||
      labels['com.docker.compose.project'] !== project ||
      typeof labels['com.docker.compose.service'] !== 'string' ||
      !value.State ||
      ['Running', 'Paused', 'Restarting', 'Dead'].some((key) => typeof Reflect.get(value.State, key) !== 'boolean') ||
      !Number.isSafeInteger(value.State.Pid)
    )
      throw recovery();
    return value;
  });
  const awaited = awaitedHelpers(values.map(({ Config }) => Config.Labels));
  for (const value of values) value.finished = hasFinished(value, awaited);
  return values;
}
type Container = Dockerode.ContainerInspectInfo & { finished?: boolean };
type Original = AppUpdateContext['originalContainers'][number];
const active = (state: { running: boolean; paused: boolean; restarting: boolean }) => state.running || state.paused || state.restarting;
const busy = ({ State }: Container) => State.Running || State.Paused || State.Restarting;
const stopped = (value: Container) => !busy(value) && !value.State.Dead && value.State.Pid === 0;

/** Pairs every current container with the saved one it still is. */
function requireOriginals(values: Container[], context: AppUpdateContext, valid: (value: Container, expected: Original) => boolean) {
  if (!sameJson(values.map(({ Id }) => Id).sort(), context.originalContainers.map(({ id }) => id).sort())) throw recovery();
  for (const value of values) {
    const expected = context.originalContainers.find(({ id }) => id === value.Id);
    if (
      !expected ||
      value.Image !== expected.imageId ||
      value.Config.Labels?.['com.docker.compose.service'] !== expected.service ||
      value.State.Dead ||
      !valid(value, expected)
    )
      throw recovery();
  }
}
export const originalStopped = (values: Container[], context: AppUpdateContext) => requireOriginals(values, context, stopped);
export class UnhealthyApp extends Error {
  constructor() {
    super('Docker reports that the new version is unhealthy.');
  }
}

function targetHealthy(values: Container[], context: AppUpdateContext, stageId: string, images: Record<string, string>) {
  const covered = new Set<string>();
  for (const value of values) {
    const service = value.Config.Labels?.['com.docker.compose.service'];
    if (
      !service ||
      !Object.hasOwn(images, service) ||
      value.Image !== images[service] ||
      value.Config.Labels?.['io.orbis.app-update.stage'] !== stageId ||
      context.originalContainers.some(({ id }) => id === value.Id) ||
      (!value.finished && (!value.State.Running || value.State.Paused || value.State.Restarting || value.State.Dead || value.State.Pid <= 0))
    )
      throw recovery();
    if (!value.finished && value.State.Health?.Status === 'unhealthy') throw new UnhealthyApp();
    if (!value.finished && value.State.Health && value.State.Health.Status !== 'healthy') throw recovery();
    covered.add(service);
  }
  if (values.every(({ finished }) => finished) || !sameJson([...covered].sort(), Object.keys(images).sort())) throw recovery();
}

export async function verifyAppUpdateRuntime(
  docker: Dockerode,
  appUrn: AppUrn,
  context: AppUpdateContext,
  stageId: string,
  images: Record<string, string>,
) {
  const current = await currentContainers(docker, appUrn);
  if (context.updateStatus === 'running') targetHealthy(current, context, stageId, images);
  else originalStopped(current, context);
}

export async function targetNeverStarted(docker: Dockerode, appUrn: AppUrn, context: AppUpdateContext) {
  if (!context.originalContainers.length) return false;
  originalStopped(await currentContainers(docker, appUrn), context);
  return true;
}

/** Whether a part of the target ended, keeps restarting or was never started. One that runs but is not healthy may only need more time. */
export async function targetFailed(docker: Dockerode, appUrn: AppUrn, context: AppUpdateContext, images: Record<string, string>, stage: string) {
  const current = await currentContainers(docker, appUrn);
  const targets = current.filter(({ Id }) => !context.originalContainers.some(({ id }) => id === Id));
  if (
    targets.some(
      ({ Config, Image, State }) =>
        Config.Labels?.['io.orbis.app-update.stage'] !== stage ||
        images[Config.Labels?.['com.docker.compose.service'] ?? ''] !== Image ||
        (State.Running && State.Health?.Status !== undefined && State.Health.Status !== 'healthy'),
    )
  )
    return false;
  const services = new Set(targets.map(({ Config }) => Config.Labels?.['com.docker.compose.service']));
  return (
    Object.keys(images).some((service) => !services.has(service)) ||
    targets.some(({ State }) => State.Restarting || State.Dead || (!State.Running && !(State.Status === 'exited' && State.ExitCode === 0)))
  );
}

/** Only preparation before checkpoint capture may finish stopping the original saved deployment. */
export async function stopOriginalUpdateRuntime(docker: Dockerode, appUrn: AppUrn, context: AppUpdateContext) {
  const values = await currentContainers(docker, appUrn);
  requireOriginals(values, context, (value, expected) => active(expected) || !busy(value));
  const signal = AbortSignal.timeout(60_000);
  for (const value of values) {
    if (value.State.Paused) await migrationEngineRequest(docker, `/containers/${value.Id}/unpause?`, 'POST', {}, signal);
    if (busy(value)) await migrationEngineRequest(docker, `/containers/${value.Id}/stop?`, 'POST', { t: 30 }, signal);
  }
  originalStopped(await currentContainers(docker, appUrn), context);
}

const originalIdentity = (values: Container[], context: AppUpdateContext) =>
  requireOriginals(values, context, ({ State }) => typeof State.StartedAt === 'string' && State.StartedAt !== '' && State.StartedAt.length <= 128);
const desiredOriginal = (value: Container, wanted: Original) =>
  active(wanted) && !value.finished
    ? value.State.Running && value.State.Pid > 0 && !value.State.Restarting && value.State.Paused === wanted.paused && !value.State.Dead
    : stopped(value);
const originalProof = (value: Container) =>
  sha256Hex(
    JSON.stringify({
      id: value.Id,
      image: value.Image,
      service: value.Config.Labels?.['com.docker.compose.service'],
      startedAt: value.State.StartedAt,
      running: value.State.Running,
      paused: value.State.Paused,
      restarting: value.State.Restarting,
      dead: value.State.Dead,
      pid: value.State.Pid,
    }),
  );

export async function verifyOriginalRollbackRuntime(docker: Dockerode, appUrn: AppUrn, context: AppUpdateContext) {
  const values = await currentContainers(docker, appUrn);
  originalIdentity(values, context);
  requireOriginals(values, context, desiredOriginal);
  return values;
}

/** Every possible old-container start/pause is journaled first. A lost reply is reconciled only from positive current state. */
export async function restoreOriginalRollbackRuntime(docker: Dockerode, appUrn: AppUrn, stage: AppUpdateStage) {
  const initial = await stage.read();
  const context = initial.context;
  if (!context || initial.phase !== 'rolled-back' || initial.rollback?.phase !== 'retained') throw recovery();
  const inspect = async (id: string) => {
    const values = await currentContainers(docker, appUrn);
    originalIdentity(values, context);
    const current = values.find(({ Id }) => Id === id);
    if (!current) throw recovery();
    return current;
  };
  const request = async (current: Container, phase: 'start' | 'pause') => {
    await stage.recordRollbackRuntime(current.Id, { phase: `${phase}-intent`, startedAt: current.State.StartedAt, proofSha256: null });
    await migrationEngineRequest(docker, `/containers/${current.Id}/${phase}?`, 'POST', {}, AbortSignal.timeout(30_000)).catch(() => undefined);
    return inspect(current.Id);
  };
  originalIdentity(await currentContainers(docker, appUrn), context);
  for (const expected of context.originalContainers) {
    let current = await inspect(expected.id);
    const recorded = async () => (await stage.read()).rollback?.runtime[expected.id];
    if (!current.State.Running && active(expected)) {
      if ((await recorded()) || !stopped(current)) throw recovery();
      current = await request(current, 'start');
    }
    if (current.State.Running && expected.paused && !current.State.Paused) {
      const previous = await recorded();
      if (previous && previous.phase !== 'start-intent') throw recovery();
      current = await request(current, 'pause');
    }
    if (!desiredOriginal(current, expected)) throw recovery();
    await stage.recordRollbackRuntime(expected.id, { phase: 'verified', startedAt: current.State.StartedAt, proofSha256: originalProof(current) });
  }
  await verifyOriginalRollbackRuntime(docker, appUrn, context);
}
