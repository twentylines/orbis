import { PortBusy } from '../../docker/published-ports';
import { AppPorts } from '../services/app-ports';
import { allowExisting } from '@/common/write-private-file';
import { AppJobService } from '../services/app-job.service';
import { completeFreshInstall } from './resume-fresh-install';
import fs, { constants } from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import type Dockerode from 'dockerode';
import type { ModuleRef } from '@nestjs/core';
import type { AppUrn } from '@runtipi/common/types';
import { dynamicComposeSchemaYaml } from '@runtipi/common/schemas';
import type { TaskPhase } from '@runtipi/common/schemas/task-history';
import { type } from 'arktype';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppFilesManager } from '../../apps/app-files-manager';
import { AppHelpers } from '../../apps/app.helpers';
import { AppsRepository } from '../../apps/apps.repository';
import { DockerService } from '../../docker/docker.service';
import { DockerComposeBuilder } from '../../docker/builders/compose.builder';
import { FreshAppStorage, freshInstallCandidate } from '../../docker/app-fresh-storage';
import { AppUpdateStage } from '../../docker/app-update-stage';
import { keepsRunning } from '../../docker/restart-loops';
import { cleanPreviousInstall, stopAppContainers } from '../../docker/app-containers';
import { AppStorageWitnessError } from '../../host-updates/app-storage-observation';
import { MarketplaceService } from '../../marketplace/marketplace.service';
import { SubnetManagerService } from '../../network/subnet-manager.service';
import { verifyInstallRequestOwnership, type InstallRequestOwnership } from '../install-request-receipt';
import type { AppEventFormInput, appEventResultSchema } from '../../queue/entities/app-events';
import { requestInputHash } from './update-app-command';

const fail = () => new Error('The app or its files changed while it was being installed.');
async function directory(name: string, mode: number) {
  if (!path.isAbsolute(name) || path.resolve(name) !== name) throw fail();
  const handles: { name: string; handle: Awaited<ReturnType<typeof fs.open>> }[] = [];
  try {
    let current = '/';
    handles.push({ name: current, handle: await fs.open(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) });
    for (const part of name.split('/').filter(Boolean)) {
      const parent = handles.at(-1);
      if (!parent) throw fail();
      current = path.join(current, part);
      const selected = process.platform === 'linux' ? `/proc/self/fd/${parent.handle.fd}/${part}` : current;
      await fs.mkdir(selected, { mode: current === name ? mode : 0o750 }).catch(allowExisting);
      handles.push({ name: current, handle: await fs.open(selected, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) });
    }
    const last = handles.at(-1);
    if (!last) throw fail();
    await last.handle.chmod(mode);
    for (const entry of handles) {
      const stat = await entry.handle.stat();
      const named = await fs.lstat(entry.name);
      if (!named.isDirectory() || stat.dev !== named.dev || stat.ino !== named.ino) throw fail();
    }
  } finally {
    await Promise.all(handles.map(({ handle }) => handle.close()));
  }
}

/** Real fresh installs only. Retained data stays on the existing non-baselining path until its history is positively known. */
export async function installFreshApp(input: {
  moduleRef: ModuleRef;
  docker: Dockerode;
  appUrn: AppUrn;
  requestId: string;
  ownership: InstallRequestOwnership;
  retried?: boolean;
  previous?: string;
  form: AppEventFormInput;
  report: (phase: TaskPhase, percent?: number) => Promise<void>;
  error: (error: unknown) => Promise<{ success: false; message: string }>;
}): Promise<typeof appEventResultSchema.infer | undefined> {
  const files = input.moduleRef.get(AppFilesManager, { strict: false });
  const paths = files.getAppPaths(input.appUrn);
  if (!paths) return undefined;
  const freshPaths = [paths.appInstalledDir, paths.appDataDir];
  if (!(await freshInstallCandidate(freshPaths))) return undefined;
  const repository = input.moduleRef.get(AppsRepository, { strict: false });
  const docker = input.moduleRef.get(DockerService, { strict: false });
  const config = input.moduleRef.get(ConfigurationService, { strict: false });
  const subnets = input.moduleRef.get(SubnetManagerService, { strict: false });
  let changed = false;
  let refused: unknown;
  const refuse = (error: unknown) => {
    refused = error;
  };
  let stage: AppUpdateStage | undefined;
  let storage: FreshAppStorage | undefined;
  let plan: Awaited<ReturnType<DockerService['prepareStagedAppUpdate']>> | undefined;
  const owned = async () => {
    const receipt = await verifyInstallRequestOwnership(input.ownership, input.appUrn, input.requestId);
    const app = await repository.getAppByUrn(input.appUrn);
    if (
      receipt.version === undefined ||
      input.ownership.skipRun !== (input.form.skipRun === true) ||
      !app ||
      app.id !== receipt.id ||
      app.createdAt !== receipt.createdAt ||
      app.appName !== receipt.appName ||
      app.appStoreSlug !== receipt.appStoreSlug ||
      app.version !== receipt.version ||
      app.status !== 'installing'
    )
      throw fail();
    return app;
  };
  const freshOwner = async () => {
    const app = await owned();
    const ledger = await repository.getMigrationLedger(app.id);
    if (ledger.baselined || ledger.migrationIds.length || app.migrationsBaselined) throw fail();
    return { app, ledger };
  };
  try {
    const { app, ledger } = await freshOwner();
    await cleanPreviousInstall(
      input.docker,
      input.appUrn,
      async () => {
        await freshOwner();
        if (!(await freshInstallCandidate(freshPaths))) throw fail();
      },
      input.previous,
    );
    await input.report('preparing');
    changed = true;
    await directory(paths.appInstalledDir, 0o750);
    await directory(paths.appDataDir, 0o777);
    const storageInput = {
      appUrn: input.appUrn,
      localDirectory: paths.appDataDir,
      docker: input.docker,
    };
    const readStoragePreparation = async () => {
      const current = await FreshAppStorage.open(storageInput);
      try {
        return { storage: current, preparation: await current.capturePreparation() };
      } catch (error) {
        await current.close();
        throw error;
      }
    };
    // Reprove the read-only witness once while the install is fresh and no journal exists.
    const prepared = await readStoragePreparation().catch(async (error: unknown) => {
      if (!(error instanceof AppStorageWitnessError) || !error.retryable) throw error;
      await freshOwner();
      if (!(await freshInstallCandidate(freshPaths))) throw fail();
      return readStoragePreparation();
    });
    storage = prepared.storage;
    const selected = await docker.beginStagedAppUpdate(input.appUrn, input.requestId, {
      appId: app.id,
      appCreatedAt: app.createdAt,
      version: app.version,
      requestInputSha256: requestInputHash(input.form),
      ...prepared.preparation,
    });
    if ((await selected.read()).retainedPinsSha256 !== null) throw fail();
    stage = selected;
    await input.moduleRef.get(MarketplaceService, { strict: false }).stageAppUpdate(input.appUrn, stage.targetDirectory, input.form.umbrelRevision);
    const [info, source] = await Promise.all([
      files.getInstalledAppInfo(input.appUrn, stage.targetDirectory, { includeDescription: false }),
      files.getSourceDockerComposeYaml(input.appUrn, stage.targetDirectory),
    ]);
    const compose = dynamicComposeSchemaYaml(source.content);
    if (!info || info.tipi_version !== app.version || compose instanceof type.errors) throw fail();
    const environment = await input.moduleRef.get(AppHelpers, { strict: false }).renderAppEnv(input.appUrn, info, input.form);
    const subnet = await subnets.planUpdateSubnet(input.appUrn, app.subnet);
    await stage.recordFreshSubnet(subnet);
    const builder = await DockerComposeBuilder.forApp(
      input.docker,
      input.form,
      config.get('internalIp'),
      paths.appDataDir,
      undefined,
      undefined,
      process.env.ORBIS_HOST_SOCKET ? (await files.getUserEnv(input.appUrn))?.content : undefined,
      compose,
    );
    await stage.stageTarget(builder.getDockerCompose(compose, input.form, input.appUrn, subnet, config.get('architecture'), info), environment);
    const targetMigrationIds = await files.getAppMigrationIds(input.appUrn, stage.targetDirectory);
    const controller = new AbortController();
    plan = await docker.prepareStagedAppUpdate(input.appUrn, stage.id, input.docker, { freshInstall: true, stage, signal: controller.signal });
    await stage.recordFreshPullPlan(plan.inputsSha256, await plan.freshPullConfiguration());
    await input.report('pulling_images');
    const { pull } = plan;
    const jobs = input.moduleRef.get(AppJobService, { strict: false });
    try {
      const images = await jobs.pullInstall(input.appUrn, input.requestId, controller, () =>
        pull((percent) => void input.report('pulling_images', percent)),
      );
      await stage.recordPulledImages(images);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      // Compose has exited. No volume, container, migration or subnet was
      // created. Retire only the verified private stage and reservation.
      try {
        await owned();
        await stage.restoreMetadata();
        return { success: false, cancelled: true, statePreserved: true, message: 'Download cancelled.' };
      } catch {
        return { success: false, cancelled: true, message: 'The download was stopped, but its files could not be removed.' };
      }
    }
    await owned();
    if (!(await plan.isCurrent())) throw fail();
    await subnets.reserveUpdateSubnet(input.appUrn, app.subnet, subnet);
    await stage.recordContext({
      purpose: 'fresh-install',
      appId: app.id,
      appCreatedAt: app.createdAt,
      fromVersion: app.version,
      toVersion: app.version,
      requestInputSha256: requestInputHash(input.form),
      authoritySha256: plan.inputsSha256,
      previousLedger: ledger,
      targetMigrationIds,
      updateStatus: input.form.skipRun ? 'stopped' : 'running',
      originalContainers: [],
    });
    await storage.initialize(stage);
    const effective = await plan.freshConfiguration();
    if (!input.form.skipRun && (!Array.isArray(effective['x-orbis-fresh-active-services']) || !effective['x-orbis-fresh-active-services'].length))
      throw fail();
    // Check all volume/bind dispositions before copying any seed data or creating containers.
    await storage.allocate(stage, effective);
    await storage.seed(stage, new Map(Object.entries(dotenv.parse(environment))));
    await owned();
    if (!(await plan.isCurrent())) throw fail();
    await files.prepareSharedFolders(input.appUrn, stage.targetDirectory);
    await input.report('publishing');
    await stage.publishTarget();
    // A failed client reply does not establish whether Compose created the containers.
    // Verify the exact recorded allocation once; never issue create again.
    await plan.createFresh(stage).catch(refuse);
    await storage.prepared(stage, effective);
    await storage.verify(stage, false);
    refused = undefined;
    await owned();
    if (!(await plan.isCurrent())) throw fail();
    await stage.beginFreshBaseline();
    // One SQL attempt only. A lost reply may be reconciled by the exact current baseline; it is never blindly retried.
    await repository.commitFreshInstallBaseline(stage).catch(() => undefined);
    await stage.confirmFreshBaseline(repository);
    await storage.verify(stage, false);
    await stage.pinFreshImages(await docker.getAppImagePinSource(input.appUrn, stage.id));
    const since = Math.floor(Date.now() / 1000);
    if (!input.form.skipRun) {
      await owned();
      if (!(await plan.isCurrent())) throw fail();
      await input.report('starting');
      await stage.activationAttempted();
      // The runtime readback below decides the outcome even if the client lost its reply.
      // The durable start intent prevents an uncertain start from being repeated.
      await plan.activate().catch(refuse);
    }
    await input.report('verifying');
    if (!input.form.skipRun && !(await keepsRunning(input.docker, input.appUrn))) {
      refused = (await docker.gaveUp(input.appUrn, since)) ?? refused;
      // Between two restarts it would look as if it ran.
      await stopAppContainers(input.docker, input.appUrn);
      throw fail();
    }
    await storage.verify(stage, !input.form.skipRun).catch(async (error: unknown) => {
      if (!input.form.skipRun) refused ??= await docker.gaveUp(input.appUrn, since);
      throw error;
    });
    refused = undefined;
    await owned();
    if (!(await plan.isCurrent())) throw fail();
    await input.report('committing');
    await completeFreshInstall({
      dataDir: config.get('directories').dataDir,
      stage,
      storage,
      repository,
      verifyRequest: async () => {
        await owned();
      },
      isCurrent: plan.isCurrent,
    });
    return {
      success: true,
      updateStatus: input.form.skipRun ? 'stopped' : 'running',
      message: `App ${input.appUrn} installed successfully${input.form.skipRun ? ' (skipped run)' : ''}`,
    };
  } catch (error) {
    if (error instanceof PortBusy && stage && !input.retried && !(await stage.read()).context) {
      const info = await files.getInstalledAppInfo(input.appUrn, stage.targetDirectory, { includeDescription: false });
      const app = await owned();
      const form = { ...input.form };
      if (
        info &&
        (await input.moduleRef.get(AppPorts, { strict: false }).choose(input.appUrn, info, form, 'install', input.requestId, stage.targetDirectory))
      ) {
        await stage.restoreMetadata();
        await plan?.release();
        await storage?.close();
        await stage.close();
        stage = undefined;
        storage = undefined;
        plan = undefined;
        const config = { ...form };
        delete config.skipRun;
        await repository.updateSettingsIfCurrent(app, { port: form.port ?? app.port, config });
        Object.assign(input.form, form);
        const retried = await installFreshApp({ ...input, retried: true });
        if (!retried) throw fail();
        return retried;
      }
    }
    // No rollback/deletion can manufacture a fresh baseline after an uncertain SQL or first-start effect.
    return { ...(await input.error(refused ?? error)), statePreserved: !changed };
  } finally {
    await plan?.release().catch(() => undefined);
    await storage?.close().catch(() => undefined);
    await stage?.close().catch(() => undefined);
  }
}
