import { ClusterGroupService } from './cluster-group.service';
import { isRecord } from '@/common/values';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AppLifecycleService } from '../app-lifecycle/app-lifecycle.service';
import { SystemService } from '../system/system.service';
import { OrbisReleaseService } from '../system/orbis-release.service';
import { OrbisReleaseChannelsService } from '../system/orbis-release-channels.service';
import { ContainerTelemetryService } from '../system/container-telemetry.service';
import { MetricHistoryService } from '../system/metric-history.service';
import { HostTelemetryService } from '../system/host-telemetry.service';
import { HostProcessesService } from '../system/host-processes.service';
import { HostSensorsService } from '../system/host-sensors.service';
import { DriveHealthService } from '../system/drive-health.service';
import { HostDeviceHistoryService } from '../system/host-device-history.service';
import { parseHostHistorySelection } from '../system/host-device-history.model';
import { metricHistoryRanges, type MetricHistoryRange } from '@runtipi/common/schemas';
import { ClusterNotCarriedOutException } from './cluster-transport';
import { HostUpdatesService, UpdateBackupFailed, withoutBackup } from '../host-updates/host-updates.service';
import { DockerAppsService } from '../docker-apps/docker-apps.service';
import { MarketplaceService } from '../marketplace/marketplace.service';
import { castAppUrn } from '@/common/helpers/app-helpers';
import { type ClusterState, ClusterStateService, clusterName, inCharge } from './cluster-state.service';
import { pairingId } from './cluster-certificate';
import type { PeerIdentity } from './cluster-wire';
import { ClusterInstallService } from './cluster-install.service';
import { ClusterAppCommandsService } from './cluster-app-commands.service';
import { ClusterAppTasksService } from './cluster-app-tasks.service';
import { ClusterSharedAppsService, type Viewer } from './cluster-shared-apps.service';
import { clusterAppActions, clusterAppLog, clusterLogRequest, newestLines, UNSUPPORTED_COMMAND } from './cluster-app.schema';
import { colorizeLogs } from '../docker/helpers/colorize-logs';
import { SentinelService } from '../system/sentinel.service';
import { ClusterLooksService, looksCommand } from './cluster-looks.service';
import { ClusterMemoryLaneService, laneCommand } from './cluster-memory-lane.service';
import { MonitoringActivityService } from '@/core/monitoring/monitoring-activity.service';

/** Every browser that shows a paired server asks for these again and again. */
const liveReadings = new Set(['telemetry', 'containers', 'host-telemetry', 'host-processes', 'host-sensors']);
const liveReuse = 900;

@Injectable()
export class ClusterService {
  private readonly live = new Map<string, Promise<unknown>>();

  constructor(
    private readonly state: ClusterStateService,
    private readonly lifecycle: AppLifecycleService,
    private readonly system: SystemService,
    private readonly releases: OrbisReleaseService,
    private readonly containers: ContainerTelemetryService,
    private readonly history: MetricHistoryService,
    private readonly host: HostTelemetryService,
    private readonly processes: HostProcessesService,
    private readonly sensors: HostSensorsService,
    private readonly hostHistory: HostDeviceHistoryService,
    private readonly updates: HostUpdatesService,
    private readonly dockerApps: DockerAppsService,
    private readonly marketplace: MarketplaceService,
    private readonly installs: ClusterInstallService,
    private readonly activity: MonitoringActivityService,
    private readonly drives: DriveHealthService,
    private readonly appCommands: ClusterAppCommandsService,
    private readonly appTasks: ClusterAppTasksService,
    private readonly sharedApps: ClusterSharedAppsService,
    private readonly channels: OrbisReleaseChannelsService,
    private readonly group?: ClusterGroupService,
    private readonly sentinel?: SentinelService,
    private readonly looks?: ClusterLooksService,
    private readonly lane?: ClusterMemoryLaneService,
  ) {}

  async remove(id: string, forget = false) {
    // A failed revocation stays visible so it can be retried; no silent orphaned trust.
    if (!forget) await this.state.send(id, { action: 'leave' });
    await this.state.transaction((state) => {
      if (state.role !== 'admin') throw new ForbiddenException('Only the admin server can remove members.');
      if (!state.peers.some((entry) => entry.id === id)) throw new NotFoundException('Paired server not found.');
      if (state.rollout?.peer === id) delete state.rollout;
      state.access = state.access?.filter((entry) => entry.id !== id);
      state.peers = state.peers.filter((entry) => entry.id !== id);
    });
    return { removed: true, remoteRevoked: !forget };
  }

  async describe(viewer?: Viewer) {
    const described = await this.state.describe();
    const looks = await this.looks?.all();
    const cluster = looks?.size
      ? {
          ...described,
          servers: described.servers.map((server) => ({ ...server, look: looks.get(server.id) })),
          ...(described.admin && { admin: { ...described.admin, look: looks.get(described.admin.id) } }),
        }
      : described;
    if (!cluster.admin || !(await this.sharedApps.offered(viewer))) return cluster;
    return { ...cluster, admin: { ...cluster.admin, apps: true } };
  }

  async read(id: string, resource: string, params: Record<string, unknown> = {}, viewer?: Viewer) {
    const state = await this.state.read();
    if (id !== state.id && resource === 'apps') return this.sharedApps.read(id, viewer);
    // A member has no way to ask its admin server. An app from the same store has the same icon here.
    if (id !== state.id && !inCharge(state) && id === state.admin?.id && resource === 'icon') return this.localRead(resource, params);
    if (id === state.id) return this.localRead(resource, params);
    const read = () => this.state.send(id, { action: 'read', resource, params });
    return liveReadings.has(resource) ? this.shared(state, id, JSON.stringify([resource, params]), read) : read();
  }

  /** Browsers that ask for the same reading within a moment get the same answer. A paired server refuses more than 512 requests in two minutes. */
  private shared(state: ClusterState, id: string, request: string, read: () => Promise<unknown>) {
    const peer = state.peers.find((entry) => entry.id === id);
    if (!peer) return read();
    const key = `${pairingId(state.id, id, peer.secret)} ${request}`;
    const running = this.live.get(key);
    if (running) return running;
    const reading = read();
    this.live.set(key, reading);
    reading.then(
      () => setTimeout(() => this.live.delete(key), liveReuse).unref(),
      () => this.live.delete(key),
    );
    return reading;
  }

  async command(id: string, action: string, payload: Record<string, unknown> = {}) {
    const state = await this.state.read();
    if (state.role === 'member' && !inCharge(state)) throw new ForbiddenException('Use the admin server for cluster commands.');
    if (id === state.id) return this.localCommand(action, payload);
    if (action === 'app') return this.appTasks.run(id, payload);
    if (action === 'install-app') return this.appTasks.install(id, payload);
    if (action === 'update-apps') return this.appTasks.updateAll(id);
    if (action === 'app-logs') {
      const request = clusterLogRequest(payload);
      const answer = clusterAppLog(await this.state.send(id, { action: 'command', command: action, payload: request }));
      const { lines, truncated } = newestLines(answer, request.lines);
      return { lines: await colorizeLogs(lines), truncated };
    }
    if (action === 'app-results' || action === looksCommand || action === laneCommand) throw new BadRequestException(UNSUPPORTED_COMMAND);
    try {
      return await this.state.send(id, { action: 'command', command: action, payload });
    } catch (error) {
      if (action === 'apply-orbis' && error instanceof ClusterNotCarriedOutException && error.peerStatus === 422)
        throw new UpdateBackupFailed(error.detail ?? error.message);
      throw error;
    }
  }

  async peer(identity: Partial<PeerIdentity>, body: Record<string, unknown>) {
    const { pairing, from } = await this.state.authorize(identity, body);
    return body.action === 'group' && this.group
      ? await this.group.receive(from, pairing, body)
      : body.action === 'assistant' && this.state.assistant
        ? await this.state.assistant(from, pairing, body)
        : await this.answer(body, pairing, from);
  }

  private async answer(body: Record<string, unknown>, pairing: string, from: string) {
    await this.state.transaction((state) => {
      if (state.admin?.id !== from) return;
      state.name = clusterName(body.clusterName, state.name);
      if (state.admin) state.admin.name = clusterName(body.adminName, state.admin.name);
    });
    if (body.action === 'leave') return this.state.leave();
    if (body.action === 'goodbye') return this.state.forget(from);
    if (body.action === 'read' && typeof body.resource === 'string') return this.localRead(body.resource, this.record(body.params), true);
    if (body.action === 'offer-apps') return this.sharedApps.offer(body.hash, pairing);
    if (body.action === 'share-apps') return this.sharedApps.receive(body.share, pairing);
    if (body.action === 'command' && body.command === 'app') return this.appCommands.run(this.record(body.payload), pairing);
    if (body.action === 'command' && body.command === 'app-results') return this.appCommands.results(this.record(body.payload), pairing);
    if (body.action === 'command' && body.command === 'app-logs') return this.appCommands.logs(this.record(body.payload));
    if (body.action === 'command' && body.command === looksCommand && this.looks) return this.looks.receive(body.payload);
    if (body.action === 'command' && body.command === laneCommand && this.lane) return this.lane.carryOut(body.payload);
    if (body.action === 'command' && typeof body.command === 'string') return this.localCommand(body.command, this.record(body.payload), pairing);
    throw new BadRequestException('Unsupported cluster request.');
  }

  private record(value: unknown): Record<string, unknown> {
    if (value === undefined) return {};
    if (!isRecord(value)) throw new BadRequestException('Invalid cluster parameters.');
    return value as Record<string, unknown>;
  }

  private range(value: unknown): MetricHistoryRange {
    if (typeof value !== 'string' || !Object.hasOwn(metricHistoryRanges, value)) throw new BadRequestException('Unsupported history range.');
    return value as MetricHistoryRange;
  }

  private async localRead(resource: string, params: Record<string, unknown>, peer = false) {
    const range = resource === 'history' || resource === 'host-history' ? this.range(params.range ?? '1h') : '1h';
    const selection = resource === 'host-history' ? parseHostHistorySelection(params.device) : null;
    if (peer && ['telemetry', 'containers', 'history', 'host-telemetry', 'host-processes', 'host-sensors', 'host-history'].includes(resource))
      this.activity.touchPeer();
    switch (resource) {
      case 'catalogue':
        return this.installs.catalogue(params);
      case 'install-context':
        return this.installs.context(params);
      case 'install-port':
        return this.installs.randomPort();
      case 'icon': {
        if (typeof params.urn !== 'string' || params.urn.length > 256) throw new BadRequestException('Choose one app icon.');
        const { image } = await this.marketplace.getAppImage(castAppUrn(params.urn));
        if (!image || image.length > 1024 * 1024) throw new NotFoundException('App icon unavailable.');
        const mime = image.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
          ? 'image/jpeg'
          : image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
            ? 'image/png'
            : image.subarray(0, 4).toString() === 'RIFF' && image.subarray(8, 12).toString() === 'WEBP'
              ? 'image/webp'
              : null;
        if (!mime) throw new NotFoundException('Unsupported app icon format.');
        return { dataUrl: `data:${mime};base64,${image.toString('base64')}` };
      }
      case 'telemetry':
        return this.system.getTelemetry();
      case 'containers':
        return this.containers.read();
      case 'docker-apps':
        return this.dockerApps.read();
      case 'history':
        return this.history.read(range);
      case 'host-telemetry':
        return this.host.read();
      case 'host-processes':
        return this.processes.read();
      case 'host-sensors':
        return this.sensors.read();
      case 'drives':
        return this.drives.read();
      case 'host-history':
        return this.hostHistory.read(range, selection);
      case 'apps':
        return { ...(await this.sharedApps.inventory()), ...(peer ? { actions: [...clusterAppActions, 'logs'] } : {}) };
      case 'build':
        return { version: process.env.ORBIS_VERSION || 'development', commit: process.env.ORBIS_COMMIT || null };
      case 'release':
        return this.releases.latest((await this.channels.read()).channel);
      case 'update-status':
        return this.updates.status();
      case 'sentinel':
        return this.sentinel?.read();
      default:
        throw new BadRequestException('Unsupported cluster resource.');
    }
  }

  private hostRequest(action: 'packages' | 'packages-job' | 'packages-refresh' | 'packages-setup' | 'restart-status' | 'restart-plan') {
    switch (action) {
      case 'packages':
        return this.updates.packages();
      case 'packages-job':
        return this.updates.packageJob();
      case 'packages-refresh':
        return this.updates.packageRefresh();
      case 'packages-setup':
        return this.updates.packageSetup();
      case 'restart-status':
        return this.updates.restartStatus();
      case 'restart-plan':
        return this.updates.restartPlan();
    }
  }

  private async localCommand(action: string, payload: Record<string, unknown>, pairing?: string) {
    switch (action) {
      case 'install-app':
        return this.installs.install(payload, { pairing });
      case 'update-apps': {
        const apps = await this.lifecycle.getAppsWithAvailableUpdates();
        const results: { urn: string; accepted: boolean }[] = [];
        for (const { info } of apps) {
          try {
            await this.lifecycle.updateApp({ appUrn: castAppUrn(info.urn), performBackup: true, pairing });
            results.push({ urn: info.urn, accepted: true });
          } catch {
            results.push({ urn: info.urn, accepted: false });
          }
        }
        return { results, queued: results.filter((item) => item.accepted).length, failed: results.filter((item) => !item.accepted).length };
      }
      case 'refresh-apps':
        await this.marketplace.initialize();
        return { refreshed: true };
      case 'plan-orbis':
        return this.updates.plan(payload.tag);
      case 'apply-orbis':
        return this.updates.apply(payload.planId, false, false, withoutBackup(payload));
      case 'cancel-orbis':
        return this.updates.cancel(payload.jobId);
      case 'smart-tools-plan':
      case 'smart-tools-status':
        if (Object.keys(payload).length) throw new BadRequestException('SMART tools requests do not accept options.');
        return action === 'smart-tools-plan' ? this.updates.smartToolsPlan() : this.updates.packageJob();
      case 'smart-tools-apply':
        if (Object.keys(payload).length !== 1 || !Object.hasOwn(payload, 'planId')) {
          throw new BadRequestException('Confirm one reviewed smartmontools installation.');
        }
        return this.updates.smartToolsApply(payload.planId);
      case 'packages':
      case 'packages-job':
      case 'packages-refresh':
      case 'packages-setup':
      case 'restart-status':
      case 'restart-plan':
        if (Object.keys(payload).length) throw new BadRequestException('This request takes no options.');
        return this.hostRequest(action);
      case 'packages-plan':
        if (Object.keys(payload).length === 1) {
          if (payload.fullUpgrade === true) return this.updates.packagePlan('all');
          if (Array.isArray(payload.names)) return this.updates.packagePlan(payload.names);
        }
        throw new BadRequestException('Choose host packages to review.');
      case 'packages-apply':
      case 'restart-apply':
        if (Object.keys(payload).length !== 1 || !Object.hasOwn(payload, 'planId')) throw new BadRequestException('Confirm one reviewed plan.');
        return action === 'packages-apply' ? this.updates.packageApply(payload.planId) : this.updates.restartApply(payload.planId);
      case 'power':
        if (!pairing || Object.keys(payload).length !== 1 || (payload.action !== 'suspend' && payload.action !== 'poweroff'))
          throw new BadRequestException('Choose one power action.');
        return this.updates.orbisPower(payload.action);
      case 'drive-self-test':
        if (Object.keys(payload).length !== 2 || !Object.hasOwn(payload, 'id') || !Object.hasOwn(payload, 'kind')) {
          throw new BadRequestException('Choose one drive and a supported self-test.');
        }
        return this.updates.driveTest(payload.id, payload.kind);
      default:
        throw new BadRequestException(UNSUPPORTED_COMMAND);
    }
  }
}
