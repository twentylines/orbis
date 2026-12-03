import path from 'node:path';
import { Readable } from 'node:stream';
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import type Dockerode from 'dockerode';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { enterBackupMutation } from '@/common/backup-maintenance';
import { installationHeld } from '@/common/installation-mode';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppLifecycleService } from '../app-lifecycle/app-lifecycle.service';
import { readFreshInstallResult } from '../app-lifecycle/install-result';
import { readAppPackageConfig } from '../app-stores/app-package-links';
import { AppFilesManager } from '../apps/app-files-manager';
import { AppsRepository } from '../apps/apps.repository';
import { DOCKERODE } from '../docker/docker.module';
import { parseDockerRegistryReference } from '../docker/app-migration-images';
import { AppStorageWitness, type AppStorageObservation } from '../host-updates/app-storage-observation';
import type { AppUrn } from '@runtipi/common/types';
import { MarketplaceService } from '../marketplace/marketplace.service';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import { assertExternalAdoptionSourceAvailable, holdDockerAdoption, readPendingDockerAdoption } from './docker-adoption-journal';
import { AdoptionStorage, type AdoptionCopy, readAdoptionArchive } from './docker-adoption-storage';
import {
  adoptionError,
  createDockerAdoptionPlan,
  DockerAdoptionError,
  hasUnmappedLayerChanges,
  type AdoptionPlan,
  type AdoptionTargetBinding,
  pathContains,
} from './docker-adoption-plan';
import { dockerAppHash, dockerId, orderedDockerMounts } from './docker-apps.model';
import { DockerAppsService } from './docker-apps.service';

type Container = Dockerode.ContainerInspectInfo;
const appProject = 'com.docker.compose.project';
const requestIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const fingerprint = (value: string) => /^(?:[0-9]+:){4}[0-9]+$/.test(value);
const networkNames = (item: Container | Dockerode.ContainerInfo) => Object.keys(item.NetworkSettings.Networks ?? {});
const overlaps = (left: string, right: string) => pathContains(left, right) || pathContains(right, left);
const errorMessage = (error: unknown) =>
  error instanceof DockerAdoptionError || error instanceof ConflictException
    ? error.message
    : 'Adoption could not be verified. Keep both deployments stopped and preserve the adoption record.';

function readCopies(raw: string, plan: AdoptionPlan) {
  const record = JSON.parse(raw) as { reviewId?: string; copies?: AdoptionCopy[] };
  if (record.reviewId !== plan.reviewId || !Array.isArray(record.copies) || record.copies.length !== plan.storage.length)
    throw adoptionError('The retained adoption snapshot does not match the approved operation.');
  for (const [index, copy] of record.copies.entries()) {
    if (
      !copy ||
      copy.relativePath !== plan.storage[index]?.relativePath ||
      !requestIdPattern.test(copy.snapshotId) ||
      !fingerprint(copy.previous) ||
      !fingerprint(copy.snapshot) ||
      !digest.test(copy.archiveSha256)
    )
      throw adoptionError('The retained adoption snapshot could not be verified.');
  }
  return record.copies;
}

@Injectable()
export class DockerAdoptionService {
  constructor(
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    @Inject(APP_ASYNC_MUTEX) private readonly mutex: AsyncMutex,
    private readonly external: DockerAppsService,
    private readonly configuration: ConfigurationService,
    private readonly applications: AppsRepository,
    private readonly files: AppFilesManager,
    private readonly lifecycle: AppLifecycleService,
    private readonly marketplace: MarketplaceService,
  ) {}

  private get dataDir() {
    return this.configuration.get('directories').dataDir;
  }

  private requireAvailable() {
    if (installationHeld()) throw new ConflictException('Finish the installation operation before adopting a Docker app.');
  }

  async status(id: string) {
    this.requireAvailable();
    if (!dockerId.test(id)) throw new ConflictException('Choose a detected Docker app.');
    const claim = await readPendingDockerAdoption(this.dataDir, id);
    return { target: claim ? { urn: claim.target, installId: claim.installId, reviewId: claim.reviewId } : null };
  }

  async prepare(id: string, appUrn: AppUrn, form: unknown) {
    this.requireAvailable();
    await this.external.adoptionCandidate(id);
    await assertExternalAdoptionSourceAvailable(this.dataDir, id);
    const { appStoreId } = extractAppUrn(appUrn);
    if (appStoreId === '_user' || appStoreId === 'external') throw new ConflictException('Choose a Runtipi-format catalogue app.');
    const packageInfo = await this.marketplace.getConfigJson(appUrn);
    if (path.basename(packageInfo.path) !== 'config.json' || !packageInfo.content)
      throw new ConflictException('Choose an available Runtipi-format catalogue app.');
    // The existing install worker positively observes fresh storage and pins the selected image. Nothing starts in this step.
    return this.lifecycle.installApp({ appUrn, form, skipRun: true, requireNew: true });
  }

  async review(id: string, appUrn: AppUrn, installId: string) {
    this.requireAvailable();
    if (this.mutex.resourceLocks.has(appUrn)) throw new ConflictException('Wait for the catalogue app installation to finish.');
    const unlock = await this.mutex.acquire(appUrn);
    try {
      const storage = await this.openWitness(appUrn);
      try {
        const plan = await this.withWitness(storage, (observed) => this.plan(id, appUrn, installId, observed.hostPath, observed.controller.id));
        const pending = await readPendingDockerAdoption(this.dataDir, id);
        if (pending && pending.reviewId !== plan.reviewId)
          throw adoptionError(
            'The original review changed during a pending copy. Preserve both deployments and restore the reviewed configuration before retrying.',
          );
        return {
          ...plan,
          recovered: pending !== undefined,
          sourceRetained: true,
          targetStartsAutomatically: false,
          dataCopy:
            'The catalogue app will use a verified copy of the original directories. Its installed package and catalogue update path are retained.',
          downtime: 'Keep the original and prepared apps stopped until the transfer finishes. Then start the catalogue app and check its data.',
          rollback:
            'The original Docker deployment is retained. Returning to it after the catalogue app accepts writes requires moving that newer data first.',
        };
      } finally {
        await storage.close();
      }
    } catch (error) {
      throw new ConflictException(errorMessage(error));
    } finally {
      unlock();
    }
  }

  async apply(id: string, appUrn: AppUrn, installId: string, reviewId: string) {
    this.requireAvailable();
    if (this.mutex.resourceLocks.has(appUrn)) throw new ConflictException('Wait for the current app operation to finish.');
    const release = enterBackupMutation();
    if (!release) throw new ConflictException('Finish the backup or recovery operation before adopting an app.');
    let unlock: (() => void) | undefined;
    const signal = AbortSignal.timeout(20 * 60 * 1000);
    try {
      unlock = await this.mutex.acquire(appUrn);
      return await this.external.withAdoptionSource(id, async () => {
        await assertExternalAdoptionSourceAvailable(this.dataDir, id, reviewId);
        const witness = await this.openWitness(appUrn, signal);
        const operation: { claim?: Awaited<ReturnType<typeof holdDockerAdoption>> } = {};
        try {
          const result = await this.withWitness(witness, async (observed) => {
            const recheck = async () => {
              signal.throwIfAborted();
              this.requireAvailable();
              const current = await this.plan(id, appUrn, installId, observed.hostPath, observed.controller.id);
              if (current.reviewId !== reviewId)
                throw adoptionError('The deployment or catalogue package changed. Request a new review before adopting it.');
              return current;
            };
            const plan = await recheck();
            const storage = await AdoptionStorage.open(observed.containerPath, reviewId, true);
            try {
              operation.claim = await holdDockerAdoption(this.dataDir, { sourceId: id, target: appUrn, reviewId, installId });
              const retained = await storage.readProof('snapshot.json').catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
              });
              let copies: AdoptionCopy[];
              if (retained === undefined) {
                copies = [];
                for (const mount of plan.storage) {
                  await recheck();
                  copies.push(
                    await storage.capture(
                      mount.relativePath,
                      path.posix.basename(mount.containerPath),
                      () => this.archive(mount.sourceId, mount.containerPath, signal),
                      signal,
                    ),
                  );
                }
                await storage.writeProof('snapshot.json', { reviewId, copies });
              } else {
                copies = readCopies(retained, plan);
                for (const [index, mount] of plan.storage.entries()) {
                  const original = await readAdoptionArchive(
                    await this.archive(mount.sourceId, mount.containerPath, signal),
                    path.posix.basename(mount.containerPath),
                    undefined,
                    signal,
                  );
                  if (original !== copies[index]?.archiveSha256)
                    throw adoptionError('Original storage changed after the snapshot. Preserve both deployments for recovery.');
                }
              }
              for (const [index, copy] of copies.entries()) {
                await recheck();
                await storage.publish(copy);
                const mount = plan.storage[index];
                if (
                  !mount ||
                  copy.archiveSha256 !==
                    (await readAdoptionArchive(
                      await this.archive(mount.targetId, mount.containerPath, signal),
                      path.posix.basename(mount.containerPath),
                      undefined,
                      signal,
                    ))
                )
                  throw adoptionError('The catalogue container did not see the verified copy. Keep both deployments stopped and retry this review.');
              }
              await recheck();
              const receipt = { schema: 'orbis.docker-adoption.v1', reviewId, sourceId: id, target: plan.target, storage: copies };
              const complete = await storage.readProof('complete.json').catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
              });
              if (complete === undefined) await storage.writeProof('complete.json', receipt);
              else if (dockerAppHash(JSON.parse(complete)) !== dockerAppHash(receipt))
                throw adoptionError('The saved adoption receipt changed. Keep the original deployment for review.');
              return { adopted: true, reviewId, appUrn, state: 'stopped' as const, sourceRetained: true };
            } finally {
              await storage.close();
            }
          });
          if (!operation.claim) throw adoptionError('The pending adoption record could not be verified.');
          await operation.claim.finish();
          return result;
        } finally {
          try {
            await operation.claim?.close();
          } finally {
            await witness.close();
          }
        }
      });
    } catch (error) {
      throw new ConflictException(errorMessage(error));
    } finally {
      unlock?.();
      release();
    }
  }

  async cancel(id: string, appUrn: AppUrn, reviewId: string) {
    this.requireAvailable();
    if (this.mutex.resourceLocks.has(appUrn)) throw new ConflictException('Wait for the current copy to settle before cancelling.');
    const release = enterBackupMutation();
    if (!release) throw new ConflictException('Finish the backup or recovery operation before cancelling adoption.');
    let unlock: (() => void) | undefined;
    try {
      unlock = await this.mutex.acquire(appUrn);
      return await this.external.withAdoptionSource(id, async () => {
        const pending = await readPendingDockerAdoption(this.dataDir, id);
        if (!pending) return { cancelled: true };
        if (pending.target !== appUrn || pending.reviewId !== reviewId) throw adoptionError('The cancellation does not match the pending adoption.');
        const { installId } = pending;
        const witness = await this.openWitness(appUrn);
        const operation: { claim?: Awaited<ReturnType<typeof holdDockerAdoption>> } = {};
        try {
          await this.withWitness(witness, async (observed) => {
            operation.claim = await holdDockerAdoption(this.dataDir, { sourceId: id, target: appUrn, reviewId, installId });
            const storage = await AdoptionStorage.open(observed.containerPath, reviewId, false);
            try {
              const proof = await storage.readProof('snapshot.json').catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
              });
              if (!proof) return;
              const value = JSON.parse(proof) as { reviewId?: string; copies?: AdoptionCopy[] };
              if (value.reviewId !== reviewId || !Array.isArray(value.copies) || value.copies.length < 1 || value.copies.length > 16)
                throw adoptionError('The pending copy needs recovery before it can be cancelled.');
              try {
                for (const copy of value.copies) {
                  if ((await storage.verifyTargetEmpty(copy.relativePath)) !== copy.previous) throw adoptionError('');
                }
              } catch {
                throw adoptionError('Verified data has started publishing. Keep both deployments stopped and retry the approved review.');
              }
            } finally {
              await storage.close();
            }
          });
          if (!operation.claim) throw adoptionError('The pending adoption record could not be verified.');
          await operation.claim.finish();
          return { cancelled: true };
        } finally {
          try {
            await operation.claim?.close();
          } finally {
            await witness.close();
          }
        }
      });
    } catch (error) {
      throw new ConflictException(errorMessage(error));
    } finally {
      unlock?.();
      release();
    }
  }

  private async withWitness<T>(witness: AppStorageWitness, operation: (observed: Readonly<AppStorageObservation>) => Promise<T>): Promise<T> {
    let failure: DockerAdoptionError | undefined;
    try {
      return await witness.use(async (_docker, observed) => {
        try {
          return await operation(observed);
        } catch (error) {
          if (error instanceof DockerAdoptionError) failure = error;
          throw error;
        }
      });
    } catch (error) {
      throw failure ?? error;
    }
  }

  private async openWitness(appUrn: AppUrn, signal?: AbortSignal) {
    return AppStorageWitness.open({
      appUrn,
      localDirectory: this.files.getAppPaths(appUrn).appDataDir,
      socketPath: process.env.ORBIS_HOST_SOCKET ?? '',
      docker: this.docker,
      signal,
    });
  }

  private async archive(container: string, directory: string, signal: AbortSignal) {
    const stream = await this.docker.getContainer(container).getArchive({ path: directory, abortSignal: signal });
    if (!(stream instanceof Readable)) throw adoptionError('The Docker data archive could not be opened.');
    return stream;
  }

  private async bindCatalogue(appUrn: AppUrn, installId: string) {
    if (!requestIdPattern.test(installId)) throw adoptionError('Provide the stopped catalogue install request ID.');
    const { appInstalledDir } = this.files.getAppPaths(appUrn);
    const [app, receipt, installedConfig, selectedConfig, installedCompose, selectedCompose, migrations] = await Promise.all([
      this.applications.getAppByUrn(appUrn),
      readFreshInstallResult(this.dataDir, appUrn, installId),
      readAppPackageConfig(appInstalledDir),
      this.marketplace.getConfigJson(appUrn),
      this.files.getSourceDockerComposeYaml(appUrn),
      this.marketplace.getSourceDockerComposeYaml(appUrn),
      this.files.getAppMigrationIds(appUrn),
    ]);
    if (
      !app ||
      !receipt ||
      receipt.status !== 'stopped' ||
      receipt.appId !== app.id ||
      app.status !== 'stopped' ||
      receipt.version !== app.version ||
      receipt.appCreatedAt !== app.createdAt ||
      receipt.migrationIds.length ||
      migrations.length ||
      !(await this.applications.readCurrentFreshInstallCommit(receipt))
    )
      throw adoptionError('The selected app needs a verified stopped catalogue installation without migration scripts.');
    if (
      path.basename(selectedConfig.path) !== 'config.json' ||
      !selectedConfig.content ||
      !installedCompose.content ||
      !selectedCompose.content
    )
      throw adoptionError('Choose the matching installed Runtipi-format package from the selected catalogue.');
    const metadata = JSON.parse(installedConfig.toString('utf-8')) as { tipi_version?: number; version?: string };
    if (
      dockerAppHash(metadata) !== dockerAppHash(selectedConfig.content) ||
      dockerAppHash(installedCompose.content) !== dockerAppHash(selectedCompose.content) ||
      metadata.tipi_version !== app.version ||
      typeof metadata.version !== 'string'
    )
      throw adoptionError('The selected catalogue package differs from the version used to prepare this app.');
    const binding: AdoptionTargetBinding = {
      urn: appUrn,
      appId: app.id,
      createdAt: app.createdAt,
      version: app.version,
      displayVersion: metadata.version,
      installId,
      packageSha256: dockerAppHash({ metadata, compose: selectedCompose.content, proof: receipt.proofSha256 }),
    };
    return { binding, catalogueCompose: installedCompose.content };
  }

  private async plan(id: string, appUrn: AppUrn, installId: string, targetHostPath: string, controllerId: string) {
    const [{ containers: sources, daemon }, { binding: target, catalogueCompose }, all, info] = await Promise.all([
      this.external.adoptionCandidate(id),
      this.bindCatalogue(appUrn, installId),
      this.docker.listContainers({ all: true }),
      this.docker.info(),
    ]);
    if (
      info.ID !== daemon ||
      !Array.isArray(info.SecurityOptions) ||
      info.SecurityOptions.some((option: string) => /(?:rootless|userns)/i.test(option)) ||
      all.length > 4096 ||
      all.some((container) => !dockerId.test(container.Id))
    )
      throw adoptionError('Adoption requires the same local rootful Docker daemon without user remapping.');
    const project = appUrn.replace(':', '_');
    const candidates = all.filter((item) => item.Labels?.[appProject] === project);
    if (candidates.length !== sources.length) throw adoptionError('The prepared catalogue app services do not match the original deployment.');
    const targets = await Promise.all(
      candidates.map(async (candidate) => {
        const selected = await this.docker.getContainer(candidate.Id).inspect();
        if (selected.Id !== candidate.Id || selected.Image !== candidate.ImageID) throw adoptionError('A prepared app container changed.');
        return selected;
      }),
    );
    const sourceIds = new Set(sources.map((source) => source.Id));
    const targetIds = new Set(targets.map((container) => container.Id));
    const sourceProjects = new Set(sources.map((source) => source.Config.Labels?.[appProject]).filter(Boolean));
    const sourceNetworks = new Set(sources.flatMap(networkNames));
    const targetNetworks = new Set(targets.flatMap(networkNames));
    if (
      sourceNetworks.size !== 1 ||
      sourceNetworks.has('bridge') ||
      all.some(
        (item) =>
          !sourceIds.has(item.Id) &&
          (sourceProjects.has(item.Labels?.[appProject] ?? '') || networkNames(item).some((name) => sourceNetworks.has(name))),
      )
    )
      throw adoptionError('The original deployment needs a private Compose network with no unrelated services or containers.');
    if (
      targetNetworks.size < 1 ||
      targetNetworks.size > 2 ||
      [...targetNetworks].some(
        (name) =>
          name !== (process.env.RUNTIPI_DOCKER_NETWORK || 'runtipi_tipi_main_network') &&
          name !== `${project}_network` &&
          name !== `${project}_${project}_network`,
      )
    )
      throw adoptionError('The prepared app uses a network outside its catalogue deployment.');
    const networks = async (names: Set<string>) =>
      Promise.all(
        [...names].map(async (name) => {
          const found = await this.docker.getNetwork(name).inspect();
          if (found.Name !== name || !dockerId.test(found.Id) || found.Scope !== 'local' || found.Driver !== 'bridge')
            throw adoptionError('The app network is not a verified local bridge.');
          return found.Id;
        }),
      );
    const [sourceNetworkIds, targetNetworkIds] = await Promise.all([networks(sourceNetworks), networks(targetNetworks)]);
    const plan = createDockerAdoptionPlan({ daemon, sourceId: id, sources, targets, target, targetHostPath, sourceNetworkIds, targetNetworkIds });

    const architecture = info.Architecture === 'aarch64' ? 'arm64' : info.Architecture === 'x86_64' ? 'amd64' : info.Architecture;
    const architectureOverride = catalogueCompose['x-runtipi']?.overrides?.find((override) => override.architecture === architecture);
    for (const source of sources) {
      const mapping = plan.storage.find((storage) => storage.sourceId === source.Id);
      if (!mapping) throw adoptionError('The selected catalogue service could not be verified.');
      const reference = architectureOverride?.services[mapping.service]?.image ?? catalogueCompose.services[mapping.service]?.image;
      if (typeof reference !== 'string') throw adoptionError('Use a catalogue package with explicit registry images for every service.');
      let sameRegistryImage = false;
      const [image, changes] = await Promise.all([this.docker.getImage(source.Image).inspect(), this.docker.getContainer(source.Id).changes()]);
      try {
        const sourceImage = parseDockerRegistryReference(source.Config.Image);
        const catalogueImage = parseDockerRegistryReference(reference);
        sameRegistryImage =
          sourceImage.repository === catalogueImage.repository &&
          image.RepoDigests?.some((value) => {
            const observed = parseDockerRegistryReference(value);
            return (
              observed.repository === catalogueImage.repository &&
              !!observed.pinned &&
              (!sourceImage.pinned || sourceImage.pinned === observed.pinned) &&
              (!catalogueImage.pinned || catalogueImage.pinned === observed.pinned)
            );
          });
      } catch {
        // A catalogue or source reference that cannot be parsed needs separate review.
      }
      if (image.Id !== source.Image || image.Os !== 'linux' || image.Architecture !== architecture || !sameRegistryImage)
        throw adoptionError('Use a registry image with a verified digest for the Docker host architecture.');
      const mountDestinations = new Set(plan.storage.filter((entry) => entry.sourceId === source.Id).map((entry) => entry.containerPath));
      if (hasUnmappedLayerChanges(changes, mountDestinations))
        throw adoptionError('The original container has changes in its writable layer. Move that data into a supported mount before adopting it.');
    }
    const volumePaths = new Map<string, string>();
    const inventoryMounts: { containerId: string; source: string }[] = [];
    for (const container of all) {
      for (const mount of container.Mounts ?? []) {
        if (mount.Type === 'tmpfs') continue;
        let source = mount.Source;
        if (!source && mount.Type === 'volume' && mount.Name) {
          const cached = volumePaths.get(mount.Name);
          if (cached === undefined) {
            const volume = await this.docker.getVolume(mount.Name).inspect();
            if (volume.Name !== mount.Name) throw adoptionError('A Docker volume changed while its storage was being reviewed.');
            source = volume.Mountpoint;
            volumePaths.set(mount.Name, source);
          } else {
            source = cached;
          }
        }
        if (!source || !path.posix.isAbsolute(source) || path.posix.normalize(source) !== source)
          throw adoptionError('A Docker mount’s host directory could not be verified.');
        inventoryMounts.push({ containerId: container.Id, source });
      }
    }
    for (const mounting of plan.storage) {
      if (mounting.sourceType === 'volume') {
        const volume = await this.docker.getVolume(mounting.sourceName).inspect();
        if (
          volume.Driver !== 'local' ||
          volume.Scope !== 'local' ||
          volume.Mountpoint !== mounting.sourcePath ||
          (volume.Options && Object.keys(volume.Options).length)
        )
          throw adoptionError('Remote, driver-backed and externally configured volumes need a separate migration.');
      }
      if (
        inventoryMounts.some(
          ({ containerId, source }) =>
            (!sourceIds.has(containerId) && overlaps(source, mounting.sourcePath)) ||
            (containerId !== controllerId && !targetIds.has(containerId) && overlaps(source, mounting.targetPath)),
        )
      )
        throw adoptionError('A data directory is shared with another workload. Keep it external until its writers can be isolated.');
    }
    const current = await this.docker.listContainers({ all: true });
    const census = (items: Dockerode.ContainerInfo[]) =>
      dockerAppHash(
        items
          .map((item) => [item.Id, item.ImageID, item.State, item.Labels, orderedDockerMounts(item.Mounts), networkNames(item).sort()])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      );
    if (census(all) !== census(current)) throw adoptionError('Docker workload membership or storage changed during review.');
    return plan;
  }
}
