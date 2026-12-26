import { SHA256 } from '@/common/values';
import { stripVTControlCharacters } from 'node:util';
import { readPendingDockerAdoption } from './docker-adoption-journal';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ConflictException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type Dockerode from 'dockerode';
import type { DockerAppRemoval, DockerApps } from '@runtipi/common/schemas';
import { castAppUrn } from '@/common/helpers/app-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppsRepository } from '../apps/apps.repository';
import { DOCKERODE } from '../docker/docker.module';
import { portInUse } from '../docker/docker.service';
import { TasksService } from '../tasks/tasks.service';
import { embeddingHeaders, embeddingPolicy, embeddingUrl, localCertificateFailure } from '../apps/app-embedding.service';
import {
  dockerWebUrls,
  dockerAppGroup,
  dockerAppHash,
  dockerAppSummary,
  dockerContainerDefinition,
  protectedDockerContainer,
} from './docker-apps.model';
import { joinLogFrames } from '../docker/container-logs';
import { hideSensitiveLines } from '@/common/sensitive-lines';
import { writePrivateFile } from '@/common/write-private-file';

type Group = { id: string; containers: Dockerode.ContainerInspectInfo[] };
type Inventory = { groups: Group[]; daemon: string; protectedContainers: number };

// Docker start does not apply Compose ordering. Only follow dependencies inside the selected group.
function dependencyOrder(containers: Group['containers']) {
  const pending = new Set(containers);
  const ordered: Group['containers'] = [];
  function visit(item: Dockerode.ContainerInspectInfo) {
    if (!pending.delete(item)) return;
    const dependencies = (item.Config.Labels?.['com.docker.compose.depends_on'] ?? '').split(',').map((entry) => entry.split(':')[0]);
    for (const other of pending) {
      const service = other.Config.Labels?.['com.docker.compose.service'];
      if (service && dependencies.includes(service)) visit(other);
    }
    ordered.push(item);
  }
  for (const item of containers) visit(item);
  return ordered;
}

@Injectable()
export class DockerAppsService {
  private cache?: { until: number; value: DockerApps };
  private pending?: { epoch: number; promise: Promise<DockerApps> };
  private epoch = 0;
  private changing = new Set<string>();

  constructor(
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    private readonly apps: AppsRepository,
    private readonly configuration: ConfigurationService,
    private readonly tasks: TasksService,
  ) {}

  async read(): Promise<DockerApps> {
    if (this.cache && this.cache.until > Date.now()) return this.cache.value;
    if (this.pending?.epoch === this.epoch) return this.pending.promise;
    const epoch = this.epoch;
    const promise = this.inventory()
      .then((inventory) => {
        const value = {
          apps: inventory.groups
            .map((group) => {
              const summary = dockerAppSummary(group.id, group.containers);
              if (summary.powerKey) {
                const urls = dockerWebUrls(group.containers, this.configuration.get('internalIp'));
                if (urls.length) summary.webUrls = urls;
              }
              return summary;
            })
            .sort((a, b) => a.name.localeCompare(b.name)),
          protectedContainers: inventory.protectedContainers,
          sampledAt: new Date().toISOString(),
        };
        if (epoch === this.epoch) this.cache = { until: Date.now() + 10000, value };
        return value;
      })
      .finally(() => {
        if (this.pending?.promise === promise) this.pending = undefined;
      });
    this.pending = { epoch, promise };
    return promise;
  }

  async checkWindow(id: string, destination: unknown, parentOrigin: unknown) {
    const target = embeddingUrl(destination);
    const parent = embeddingUrl(parentOrigin, true);
    if (!target || !parent || !SHA256.test(id)) throw new NotFoundException();
    const app = (await this.read()).apps.find((item) => item.id === id);
    if (!app?.webUrls?.includes(target.href)) throw new NotFoundException();
    const targetUrl = target.href;
    if (parent.origin === target.origin) return { targetUrl, status: 'blocked', reason: 'same-origin' };
    if (parent.protocol === 'https:' && target.protocol !== 'https:') return { targetUrl, status: 'blocked', reason: 'mixed-content' };
    try {
      return { targetUrl, ...embeddingPolicy(await embeddingHeaders(target), parent, target) };
    } catch (error) {
      if (localCertificateFailure(error, target, parent, this.configuration.get('internalIp')))
        return { targetUrl, status: 'blocked', reason: 'local-certificate' };
      return { targetUrl, status: 'unknown', reason: 'unreachable' };
    }
  }

  async webContainer(id: string, target: URL) {
    const group = (await this.inventory()).groups.find((group) => group.id === id);
    return group?.containers.find((item) => dockerWebUrls([item], this.configuration.get('internalIp')).includes(target.href))?.Id;
  }

  private async inventory(): Promise<Inventory> {
    try {
      const signal = AbortSignal.timeout(10000);
      // The installed Dockerode supports abortSignal here; its info overload omits the options argument.
      const readInfo = this.docker.info.bind(this.docker) as (options: { abortSignal: AbortSignal }) => Promise<{ ID?: string }>;
      const [info, all, registered] = await Promise.all([
        readInfo({ abortSignal: signal }),
        this.docker.listContainers({ all: true, abortSignal: signal }),
        this.apps.getApps('names'),
      ]);
      if (!info.ID || all.length > 4096 || all.some((item) => !SHA256.test(item.Id)) || new Set(all.map((item) => item.Id)).size !== all.length) {
        throw new Error('Invalid Docker inventory');
      }
      const registeredUrns = new Set(registered.map((app) => `${app.appName}:${app.appStoreSlug}`));
      const registeredProjects = new Set(registered.map((app) => `${app.appName}_${app.appStoreSlug}`));
      const blockedGroups = new Set(
        all
          .filter(
            (item) =>
              protectedDockerContainer(item) ||
              registeredUrns.has(item.Labels?.['runtipi.appurn'] ?? '') ||
              registeredProjects.has(item.Labels?.['com.docker.compose.project'] ?? ''),
          )
          .map((item) => JSON.stringify(dockerAppGroup(item))),
      );
      const candidates = all.filter((item) => !blockedGroups.has(JSON.stringify(dockerAppGroup(item))));
      const inspected: Dockerode.ContainerInspectInfo[] = [];
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, candidates.length) }, async () => {
          while (next < candidates.length) {
            const candidate = candidates[next++];
            if (!candidate) break;
            const value = await this.docker.getContainer(candidate.Id).inspect({ abortSignal: signal });
            if (
              value.Id !== candidate.Id ||
              value.Image !== candidate.ImageID ||
              JSON.stringify(value.Config.Labels ?? {}) !== JSON.stringify(candidate.Labels ?? {})
            ) {
              throw new Error('Docker app changed during inspection');
            }
            inspected.push(value);
          }
        }),
      );
      const current = await this.docker.listContainers({ all: true, abortSignal: signal });
      const membership = (rows: Dockerode.ContainerInfo[]) =>
        rows.map((item) => [item.Id, item.ImageID, item.Labels]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      if (JSON.stringify(membership(all)) !== JSON.stringify(membership(current))) throw new Error('Docker app membership changed');
      const groups = new Map<string, Dockerode.ContainerInspectInfo[]>();
      const byId = new Map(all.map((item) => [item.Id, item]));
      for (const item of inspected) {
        const original = byId.get(item.Id);
        if (!original) throw new Error('Docker app disappeared');
        const id = dockerAppHash([info.ID, dockerAppGroup(original)]);
        const group = groups.get(id) ?? [];
        group.push(item);
        groups.set(id, group);
      }
      return {
        daemon: info.ID,
        protectedContainers: all.length - candidates.length,
        groups: [...groups].map(([id, containers]) => ({ id, containers: containers.sort((a, b) => a.Id.localeCompare(b.Id)) })),
      };
    } catch {
      throw new ServiceUnavailableException('Docker apps could not be inspected. Refresh before making changes.');
    }
  }

  private review(inventory: Inventory, group: Group): DockerAppRemoval {
    const storage = group.containers.flatMap((container) =>
      container.Mounts.flatMap<DockerAppRemoval['storage'][number]>((mount) => {
        if (mount.Type === 'bind') return [{ type: 'bind' as const, name: mount.Source, destination: mount.Destination }];
        if (mount.Type === 'volume') return [{ type: 'volume' as const, name: mount.Name ?? mount.Source, destination: mount.Destination }];
        return [];
      }),
    );
    return {
      app: dockerAppSummary(group.id, group.containers),
      reviewId: dockerAppHash([inventory.daemon, group.id, group.containers.map((item) => [dockerContainerDefinition(item), item.State.Status])]),
      storage: [...new Map(storage.map((item) => [JSON.stringify(item), item])).values()].sort(
        (a, b) => a.destination.localeCompare(b.destination) || a.name.localeCompare(b.name),
      ),
      retainsData: true,
    };
  }

  private selected(inventory: Inventory, id: string) {
    if (!SHA256.test(id)) throw new NotFoundException('Docker app was not found.');
    const group = inventory.groups.find((item) => item.id === id);
    if (!group) throw new NotFoundException('Docker app changed or is now managed by Orbis. Refresh the app list.');
    return group;
  }

  async adoptionCandidate(id: string) {
    const inventory = await this.inventory();
    const group = this.selected(inventory, id);
    return { daemon: inventory.daemon, containers: group.containers };
  }

  async withDockerApp<T>(id: string, operation: () => Promise<T>) {
    if (!SHA256.test(id)) throw new NotFoundException('Docker app was not found.');
    if (this.changing.has(id)) throw new ConflictException('A Docker operation is already in progress for this app.');
    this.changing.add(id);
    try {
      return await operation();
    } finally {
      this.changing.delete(id);
      this.epoch++;
      this.cache = undefined;
    }
  }

  async powerTarget(id: string, powerKey: string) {
    if (!SHA256.test(powerKey)) throw new ConflictException('Refresh the Docker app list.');
    if (await readPendingDockerAdoption(this.configuration.get('directories').dataDir, id)) {
      throw new ConflictException('Finish adopting this app first.');
    }
    const group = this.selected(await this.inventory(), id);
    const app = dockerAppSummary(id, group.containers);
    if (app.powerKey !== powerKey) throw new ConflictException('The app changed. Refresh the Docker app list.');
    return { app, containers: group.containers };
  }

  async logs(id: string, powerKey: string, containerId: string) {
    const { containers } = await this.powerTarget(id, powerKey);
    const target = containers.find((item) => item.Id === containerId);
    if (!target) throw new NotFoundException('Container is no longer part of this app.');
    try {
      const raw = await this.docker
        .getContainer(target.Id)
        .logs({ stdout: true, stderr: true, follow: false, tail: 80, abortSignal: AbortSignal.timeout(8000) });
      const output = target.Config.Tty ? (Buffer.isBuffer(raw) ? raw : Buffer.from(JSON.stringify(raw))) : joinLogFrames(raw);
      const text = stripVTControlCharacters(output.toString('utf8'));
      return { text: hideSensitiveLines(text).slice(-32768) };
    } catch {
      throw new ServiceUnavailableException('Logs are unavailable for this container.');
    }
  }

  async power(id: string, powerKey: string, action: 'start' | 'stop' | 'restart') {
    return this.withDockerApp(id, async () => {
      const { containers } = await this.powerTarget(id, powerKey);
      const restarting = action === 'restart';
      if (restarting && containers.some((item) => item.State.Status !== 'running'))
        throw new ConflictException('Start all containers before restarting.');
      const starting = action !== 'stop';
      const ordered = dependencyOrder(containers);
      try {
        for (const target of starting ? ordered : ordered.reverse()) {
          const container = this.docker.getContainer(target.Id);
          const current = await container.inspect();
          if (dockerContainerDefinition(target) !== dockerContainerDefinition(current)) {
            throw new ConflictException('The app changed. Refresh the Docker app list.');
          }
          if (restarting) {
            if (current.State.Status !== 'running') throw new ConflictException('The app is no longer running.');
            await container.restart({ t: 30 });
            continue;
          }
          if (current.State.Paused) await container.unpause();
          if (starting) {
            if (!current.State.Running && !current.State.Restarting) await container.start();
          } else if (current.State.Running || current.State.Restarting) {
            await container.stop({ t: 30 });
          }
        }
        const { app } = await this.powerTarget(id, powerKey);
        if (!app.containers.every(({ state }) => (starting ? state === 'running' : state === 'created' || state === 'exited'))) {
          throw new ConflictException('Some containers did not reach the requested state. Check the app status.');
        }
        return app;
      } catch (error) {
        if (error instanceof ConflictException || error instanceof NotFoundException) throw error;
        const reason = portInUse(error instanceof Error ? error.message : '') ?? 'Check its status and retry.';
        throw new ServiceUnavailableException(`Docker could not ${action} the whole app. ${reason}`);
      }
    });
  }

  async removalReviews(ids: string[]) {
    const inventory = await this.inventory();
    return [...new Set(ids)].map((id) => this.review(inventory, this.selected(inventory, id)));
  }

  async removalReview(id: string): Promise<DockerAppRemoval> {
    const inventory = await this.inventory();
    return this.review(inventory, this.selected(inventory, id));
  }

  async uninstall(id: string, reviewId: string, name: string) {
    if (!SHA256.test(id)) throw new NotFoundException('Docker app was not found.');
    if (this.changing.has(id)) throw new ConflictException('A Docker operation is already in progress for this app.');
    this.changing.add(id);
    this.epoch++;
    this.cache = undefined;
    const removed = new Set<string>();
    const requestId = randomUUID();
    const event = { requestId, appUrn: castAppUrn(`docker-${id.slice(0, 12)}:external`), command: 'uninstall' as const, displayName: name };
    let journal: string | undefined;
    let record: Record<string, unknown> | undefined;
    let started = false;
    try {
      if (await readPendingDockerAdoption(this.configuration.get('directories').dataDir, id)) {
        throw new ConflictException('Finish or recover the pending Docker adoption before uninstalling the original.');
      }
      const inventory = await this.inventory();
      const group = this.selected(inventory, id);
      const review = this.review(inventory, group);
      if (review.reviewId !== reviewId || review.app.name !== name) throw new ConflictException('Docker app changed. Review the uninstall again.');
      if (!review.app.removable) throw new ConflictException(review.app.unavailableReason ?? 'This app cannot be uninstalled yet.');
      const directory = path.join(this.configuration.get('directories').dataDir, 'state', 'orbis-docker-apps');
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      journal = path.join(directory, `${requestId}.json`);
      record = {
        requestId,
        appId: id,
        name,
        reviewId,
        containerIds: group.containers.map((item) => item.Id),
        definitions: group.containers.map((item) => ({ id: item.Id, hash: dockerContainerDefinition(item) })),
        storage: review.storage,
        removedIds: [],
        phase: 'prepared',
      };
      await this.writeRecord(journal, record);
      await this.tasks.enqueue(event);
      await this.tasks.start(event);
      started = true;
      for (const original of group.containers) {
        const current = await this.inventory();
        const remaining = this.selected(current, id);
        const expected = group.containers.filter((item) => !removed.has(item.Id));
        if (
          current.daemon !== inventory.daemon ||
          JSON.stringify(remaining.containers.map(dockerContainerDefinition)) !== JSON.stringify(expected.map(dockerContainerDefinition))
        ) {
          throw new ConflictException('Docker app changed during uninstall. Remaining containers were retained.');
        }
        const container = this.docker.getContainer(original.Id);
        record.phase = 'stopping';
        record.currentContainerId = original.Id;
        await this.writeRecord(journal, record);
        const state = await container.inspect();
        if (state.State.Paused) await container.unpause();
        if (state.State.Running || state.State.Restarting) await container.stop({ t: 30 });
        const stopped = await container.inspect();
        if (stopped.State.Running || stopped.State.Restarting || dockerContainerDefinition(stopped) !== dockerContainerDefinition(original)) {
          throw new ConflictException('Docker app changed or could not be stopped. It was not removed.');
        }
        record.phase = 'removing';
        await this.writeRecord(journal, record);
        await container.remove({ v: false, force: false });
        removed.add(original.Id);
        record.removedIds = [...removed];
        await this.writeRecord(journal, record);
      }
      record.phase = 'completed';
      await this.writeRecord(journal, record);
      await this.tasks.finish(event, true);
      return { success: true, requestId, removedContainers: removed.size, retainedData: true };
    } catch (error) {
      if (journal && record) await this.writeRecord(journal, { ...record, phase: 'failed', removedIds: [...removed] }).catch(() => undefined);
      const known = error instanceof ConflictException || error instanceof NotFoundException || error instanceof ServiceUnavailableException;
      const message = known
        ? error.message
        : 'Uninstall did not finish. Refresh the app list to review the remaining containers. Persistent data was retained.';
      if (started) await this.tasks.finish(event, false, { error: message });
      throw known ? error : new ServiceUnavailableException(message);
    } finally {
      this.changing.delete(id);
      this.epoch++;
      this.cache = undefined;
    }
  }

  private writeRecord(file: string, value: Record<string, unknown>) {
    return writePrivateFile(file, `${JSON.stringify(value)}\n`);
  }
}
