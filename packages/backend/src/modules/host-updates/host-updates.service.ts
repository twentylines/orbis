import type { SmartToolsPlan } from '@runtipi/common/schemas/drive-health';
import http from 'node:http';
import { notifyClientStatusChanged } from '@/common/restoration-status';
import { followUpdate } from '@/common/update-gate';
import path from 'node:path';
import { BadRequestException, UnprocessableEntityException, HttpException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { gt, valid } from 'semver';
import {
  isPublishedOrbisReleaseTag,
  isStableOrbisReleaseTag,
  releaseAllowedOnChannel,
  downgradeAllowedOnChannel,
  type OrbisReleaseChannel,
} from '@runtipi/common/schemas/orbis-release-channel';
import { isRecord } from '@/common/values';
import { ConfigurationService, type NetworkSettings } from '@/core/config/configuration.service';
import { OrbisReleaseChannelsService } from '../system/orbis-release-channels.service';
import { DriveHealthService } from '../system/drive-health.service';

const PLAN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PACKAGE_NAME = /^[a-zA-Z0-9_+][a-zA-Z0-9_+.-]*(?::[a-zA-Z0-9][a-zA-Z0-9_+-]*)?$/;
const MAX_RESPONSE_BYTES = 64 * 1024;
const CORE_APPLY_TIMEOUT_MS = 120_000;
const PACKAGE_PLAN_TTL_SECONDS = 15 * 60;
/** Maximum number of individually selected packages. */
export const MAX_PACKAGES = 1000;

/** These answer with the job that they started. */
const startsJob = /\/(?:apply|recover)$|^\/v1\/packages\/(?:setup|refresh)$/;

const requestTimeout = (endpoint: string) => {
  if (endpoint === '/v1/plan') return 90_000;
  if (endpoint === '/v1/apply' || endpoint.startsWith('/v1/update-backup/')) return CORE_APPLY_TIMEOUT_MS;
  // PackageKit reads every repository first, which takes a small server long.
  if (endpoint === '/v1/packages/plan') return 300_000;
  if (endpoint === '/v1/packages') return 200_000;
  if (/^\/v1\/(?:packages\/(?:apply|setup|refresh)$|drives\/tools\/)/.test(endpoint)) return 60_000;
  if (endpoint === '/v1/drives/test' || endpoint === '/v1/network') return 35_000;
  if (endpoint === '/v1/ssh') return 45_000;
  if (/^\/v1\/(?:backups|app-data)\//.test(endpoint)) return 120_000;
  if (endpoint === '/v1/backups' || endpoint === '/v1/app-data') return 30_000;
  if (endpoint.startsWith('/v1/history')) return 120_000;
  if (endpoint.startsWith('/v1/packages/changelog')) return 25_000;
  return 10_000;
};

const responseLimit = (endpoint: string) => {
  if (endpoint.startsWith('/v1/backups') || endpoint.startsWith('/v1/history') || endpoint === '/v1/packages' || endpoint === '/v1/packages/plan')
    return 8 * 1024 * 1024;
  // A job answers with the end of up to two logs.
  return endpoint === '/v1/packages/job' ? 1024 * 1024 : MAX_RESPONSE_BYTES;
};

class HostFailure extends Error {}

export class UpdateBackupFailed extends UnprocessableEntityException {}

export function withoutBackup(body: Record<string, unknown>, stable = false) {
  if (
    !isRecord(body) ||
    typeof body.planId !== 'string' ||
    Object.keys(body).some((key) => key !== 'planId' && key !== 'withoutBackup' && !(stable && key === 'force')) ||
    ('withoutBackup' in body && typeof body.withoutBackup !== 'boolean')
  )
    throw new BadRequestException('Choose one update plan and whether to skip the backup.');
  return body.withoutBackup === true;
}

export type SshAccess = { available: false } | { available: true; enabled: boolean; user: string | null; address: string | null };
const sshAccess = (answer: unknown): SshAccess => {
  if (!isRecord(answer) || answer.available !== true || typeof answer.enabled !== 'boolean') return { available: false };
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
  return { available: true, enabled: answer.enabled, user: text(answer.user), address: text(answer.address) };
};

export type HostDownloadProgress = {
  schema: 'orbis.download-progress.v1';
  phase: 'downloading' | 'extracting' | 'complete';
  currentBytes: number;
  totalBytes: number | null;
  totalKnown: boolean;
  alreadyCached: boolean;
  layersComplete: number;
  layersTotal: number;
  updatedAt: number;
};

export type HostUpdateStatus = {
  available: boolean;
  capabilities?: string[];
  restoreNotice?: {
    id: string;
    state: 'complete' | 'undone';
    moment: string;
    app: string | null;
    path: string | null;
    safetyMoment: string | null;
    at: number;
    reason: string | null;
  } | null;
  automaticPackages?: { available: boolean; reason: string | null };
  publisherSignatureRequiredFrom?: string;
  enrolled?: boolean;
  currentTag?: string | null;
  currentDigest?: string | null;
  coreState?: string;
  coreHealth?: string;
  imageMatches?: boolean;
  reason?: string;
  job?: {
    id: string;
    state: string;
    targetTag: string;
    backupPolicy?: 'none' | 'automatic';
    startedAt: number;
    finishedAt?: number;
    message?: string;
    phase?: string | null;
    backupId?: string;
    backupPercent?: number | null;
    download?: HostDownloadProgress;
    component?: { completed: number; total: number };
  } | null;
};

export type HostUpdatePlan = {
  planId: string;
  currentTag: string;
  targetTag: string;
  targetDigest: string;
  snapshotBytes: number;
  appsMustBeStopped: boolean;
  backupPolicy?: 'none' | 'automatic';
};

export type HostPackage = {
  name: string;
  installedVersion: string;
  candidateVersion: string;
  downloadBytes: number | null;
  security: boolean;
  ready?: boolean;
  sources: Array<{ origin: string | null; archive: string | null; site: string | null; trusted: boolean }>;
};

export type HostPackageInventory = {
  available: boolean;
  reason?: string;
  manager?: 'apt' | 'packagekit';
  setupPackages?: string[];
  fullUpgradeOnly?: boolean;
  operatingSystem?: string;
  checkedAt?: string;
  indexesUpdatedAt?: string | null;
  rebootRequired?: boolean;
  packageCount?: number;
  readiness?: 'available' | 'unavailable';
  readyPackageCount?: number;
  deferredPackageCount?: number;
  truncated?: boolean;
  packages?: HostPackage[];
};

export type HostPackageChangelog = {
  name: string;
  candidateVersion: string;
  available: boolean;
  source: string;
  body?: string;
  truncated?: boolean;
  reason?: string;
};

export type HostPackageOperation = {
  name: string;
  installedVersion: string | null;
  candidateVersion: string;
  action: 'install' | 'upgrade';
};

export type HostPackagePlan = {
  planId: string;
  createdAt: number;
  expiresAt: number;
  selected: HostPackage[];
  operations: HostPackageOperation[];
};

type HostPackageJob = {
  id: string;
  kind?: 'refresh' | 'smart-tools' | 'setup';
  retryable?: boolean;
  state: 'queued' | 'running' | 'complete' | 'failed' | 'interrupted';
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  message?: string;
  exitCode?: number;
  rebootRequired?: boolean;
  operationCount?: number;
  /** It ended before it changed any package. */
  untouched?: boolean;
  output?: { text: string; bytes: number; truncated: boolean; updatedAt: number | null };
};

export type HostPackageJobStatus = {
  available: boolean;
  job: (HostPackageJob & { lastUpdate?: HostPackageJob; lastUpdateOutput?: HostPackageJob['output'] }) | null;
};

export type HostRestartStatus = {
  available: boolean;
  reason?: string;
  rebootRequired?: boolean;
  job: null | {
    id: string;
    state: 'restarting' | 'complete' | 'failed';
    createdAt: number;
    finishedAt?: number;
    message: string;
  };
};

export type HostAppDataStatus = {
  folder: string;
  path: string;
  home: string;
  split: string | null;
  missing: null | { path: string; replaced: boolean; copyId: string | null; since: number | null; fallbackId: string };
  move: null | {
    id: string;
    state: 'changing' | 'undoing' | 'complete' | 'undone';
    step: string;
    percent: number | null;
    reason: string | null;
    notes: string[];
    failed: Array<{ app: string; reason: string }>;
    from: string;
    to: string;
    started: number | null;
    changed: number;
  };
  old: Array<{ path: string; bytes: number; since: number; removing: boolean; reason: string | null }>;
};

export type HostAppDataReview = { from: string; to: string; disk: string | null; free: number; notes: string[] };

export type HostRestartPlan = { planId: string; expiresAt: number; rebootRequired: boolean };

@Injectable()
export class HostUpdatesService {
  private readonly socketPath = process.env.ORBIS_HOST_SOCKET;
  private readonly plans = new Map<string, { downgrade: boolean; returnToStable: boolean; revision: string; expiresAt: number; waiting?: string }>();

  constructor(
    private readonly channels: OrbisReleaseChannelsService,
    @Inject(DriveHealthService) private readonly drives: DriveHealthService,
    @Inject(ConfigurationService) private readonly config?: ConfigurationService,
  ) {}

  private requireSocket(): string {
    if (!this.socketPath || !path.isAbsolute(this.socketPath) || this.socketPath.includes('\0')) {
      throw new ServiceUnavailableException('The Orbis host service is not connected.');
    }
    return this.socketPath;
  }

  private async call<T>(
    endpoint:
      | '/v1/status'
      | '/v1/channel'
      | '/v1/plan'
      | '/v1/download'
      | '/v1/apply'
      | '/v1/update-backup/apply'
      | '/v1/update-backup/cancel'
      | '/v1/recover'
      | '/v1/packages'
      | '/v1/packages/job'
      | '/v1/packages/plan'
      | '/v1/packages/apply'
      | '/v1/packages/setup'
      | '/v1/packages/refresh'
      | '/v1/orbis/power'
      | '/v1/restart'
      | '/v1/restart/plan'
      | '/v1/restart/apply'
      | '/v1/drives/test'
      | '/v1/tailscale/setup'
      | '/v1/ssh'
      | '/v1/network'
      | `/v1/network?id=${string}`
      | `/v1/backups${string}`
      | `/v1/app-data${string}`
      | `/v1/history${string}`
      | '/v1/drives/tools/plan'
      | '/v1/drives/tools/apply'
      | `/v1/packages/changelog?name=${string}`,
    body?: object,
  ): Promise<T> {
    const socketPath = this.requireSocket();
    const payload = body === undefined ? undefined : JSON.stringify(body);
    // A review changes nothing on the server, so only other requests leave their outcome open.
    const changes = payload !== undefined && !/\/(?:plan|check)$/.test(endpoint);
    const signal = AbortSignal.timeout(requestTimeout(endpoint));
    const response = await new Promise<{ status: number; data: unknown }>((resolve, reject) => {
      const request = http.request(
        {
          socketPath,
          path: endpoint,
          method: payload === undefined ? 'GET' : 'POST',
          signal,
          headers: payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('error', reject);
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > responseLimit(endpoint)) res.destroy(new HostFailure('sent more than Orbis accepts'));
            else chunks.push(chunk);
          });
          res.on('end', () => {
            try {
              const status = res.statusCode ?? 502;
              const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
              const accepted = status >= 200 && status < 300;
              if (accepted && (!isRecord(data) || (startsJob.test(endpoint) && typeof data.jobId !== 'string')))
                throw new Error('Not an answer of the host service');
              resolve({ status, data });
            } catch {
              reject(new HostFailure('sent an answer that Orbis cannot read'));
            }
          });
        },
      );
      request.on('error', reject);
      request.end(payload);
    }).catch((error: NodeJS.ErrnoException) => {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code ?? '')) throw new ServiceUnavailableException('The Orbis host service is not running.');
      const problem = signal.aborted
        ? 'did not answer in time'
        : error instanceof HostFailure
          ? error.message
          : 'ended the connection before it had answered';
      throw new ServiceUnavailableException(
        `The Orbis host service ${problem}.${changes ? ' The request may still have been carried out. Check its current state before trying again.' : ''}`,
      );
    });
    if (response.status < 200 || response.status >= 300) {
      if (response.status === 404 && endpoint === '/v1/orbis/power')
        throw new ServiceUnavailableException('Update the Orbis host service to enable power controls.');
      if (response.status === 404 && endpoint.startsWith('/v1/restart')) {
        throw new ServiceUnavailableException('Update the Orbis host service to enable server restarts.');
      }
      if (response.status === 404 && endpoint.startsWith('/v1/app-data'))
        throw new ServiceUnavailableException('Update the Orbis host service to move the app data.');
      const message =
        typeof response.data === 'object' && response.data !== null && 'error' in response.data && typeof response.data.error === 'string'
          ? response.data.error
          : 'The host operation was rejected.';
      throw new HttpException(message, response.status);
    }
    return response.data as T;
  }

  async status(): Promise<HostUpdateStatus> {
    if (!this.socketPath) return { available: false, reason: 'The Orbis host service is not connected.' };
    try {
      return await this.call<HostUpdateStatus>('/v1/status');
    } catch (error) {
      return { available: false, reason: error instanceof Error ? error.message : 'The Orbis host service is unavailable.' };
    }
  }

  private async requireChannelSupport() {
    const status = await this.status();
    if (!status.available || !status.capabilities?.includes('release-channels.v1')) {
      throw new ServiceUnavailableException({
        code: 'host-channel-support-required',
        message: 'Connect or update the Orbis host service with the current installer to change update channels.',
      });
    }
  }

  async changeReleaseChannel(channel: OrbisReleaseChannel, revision: string, acknowledgeNightly = false) {
    await this.requireChannelSupport();
    await this.call('/v1/channel', { channel, revision, acknowledgeNightly });
    const result = await this.channels.status();
    if (result.current !== channel)
      throw new ServiceUnavailableException('The host did not confirm the selected release channel. Refresh its status.');
    return result;
  }

  backups<T>(action: string, body?: object): Promise<T> {
    return this.call<T>(`/v1/backups${action}`, body);
  }

  history<T>(action: string, body?: object): Promise<T> {
    return this.call<T>(`/v1/history${action}`, body);
  }

  /** As they are on the server, which may have been told something else than the dashboard. */
  networkSettings(): Promise<NetworkSettings> {
    return this.call('/v1/network');
  }

  async changeNetwork(order: { before: NetworkSettings; changes: Partial<NetworkSettings>; proxyFile: string | null }) {
    const { id, tailnet } = await this.call<{ id: unknown; tailnet?: string | null }>('/v1/network', order);
    if (typeof id !== 'string') throw new ServiceUnavailableException('The Orbis host service did not say how the change goes on.');
    return { id, tailnetAddress: tailnet ?? null };
  }

  async networkStatus(id: string) {
    const change = await this.call<{ id: string; state: 'running' | 'complete' | 'undone'; reason: string | null; tailnet?: string | null }>(
      `/v1/network?id=${id}`,
    );
    return { id: change.id, state: change.state, reason: change.reason, tailnetAddress: change.tailnet ?? null };
  }

  appData<T>(action = '', body?: object): Promise<T> {
    return this.call<T>(`/v1/app-data${action}`, body);
  }

  packages(): Promise<HostPackageInventory> {
    return this.call<HostPackageInventory>('/v1/packages');
  }

  private async requireSmartToolsSupport() {
    const status = await this.status();
    if (status.capabilities?.includes('packages.external.v1'))
      throw new ServiceUnavailableException('Install smartmontools with the host package manager, then refresh Drive health.');
    if (!status.available || !status.capabilities?.includes('drives.tools-install.v1')) {
      throw new ServiceUnavailableException('Update the Orbis host service or install smartmontools using your host package manager.');
    }
  }

  async smartToolsPlan(): Promise<SmartToolsPlan> {
    await this.requireSmartToolsSupport();
    const plan = await this.call<SmartToolsPlan>('/v1/drives/tools/plan', {});
    if (
      !PLAN_ID.test(plan.planId) ||
      !Number.isFinite(plan.createdAt) ||
      !Number.isFinite(plan.expiresAt) ||
      plan.createdAt <= 0 ||
      plan.expiresAt <= plan.createdAt ||
      plan.expiresAt - plan.createdAt > PACKAGE_PLAN_TTL_SECONDS ||
      !Array.isArray(plan.selected) ||
      plan.selected.length < 1 ||
      plan.selected.length > 2 ||
      !plan.selected.every((item) => item && typeof item === 'object') ||
      new Set(plan.selected.map((item) => item.name)).size !== plan.selected.length ||
      !plan.selected.some((item) => item.name === 'smartmontools') ||
      !plan.selected.every(
        (item) =>
          ['smartmontools', 'libcap-ng0'].includes(item.name) &&
          item.installedVersion === null &&
          typeof item.candidateVersion === 'string' &&
          /^[0-9][A-Za-z0-9.+:~_-]{0,127}$/.test(item.candidateVersion),
      ) ||
      !Array.isArray(plan.operations) ||
      plan.operations.length !== plan.selected.length ||
      !plan.operations.every((item) => item && typeof item === 'object') ||
      new Set(plan.operations.map((item) => item.name)).size !== plan.selected.length ||
      !plan.operations.every(
        (item) =>
          item.action === 'install' &&
          item.installedVersion === null &&
          plan.selected.some((selected) => selected.name === item.name && selected.candidateVersion === item.candidateVersion),
      )
    ) {
      throw new ServiceUnavailableException('The host returned an invalid SMART tools review. No installation was started.');
    }
    return plan;
  }

  async smartToolsApply(planId: unknown): Promise<{ jobId: string; state: string }> {
    if (typeof planId !== 'string' || !PLAN_ID.test(planId)) throw new BadRequestException('Review the SMART tools installation before confirming.');
    await this.requireSmartToolsSupport();
    return this.call('/v1/drives/tools/apply', { planId });
  }

  async tailscaleSetup(start: boolean) {
    const { phase, url } = await this.call<{ phase: unknown; url?: unknown }>('/v1/tailscale/setup', start ? {} : undefined);
    if (phase === 'sign-in' && typeof url === 'string' && /^https:\/\/login\.tailscale\.com\/a\/[a-zA-Z0-9_-]{1,256}$/.test(url))
      return { phase, url };
    if (typeof phase === 'string' && ['idle', 'starting', 'installing', 'connecting', 'ready', 'retry'].includes(phase)) return { phase };
    throw new ServiceUnavailableException('Please try private access setup again.');
  }

  driveTest(id: unknown, kind: unknown): Promise<{ accepted: boolean; message: string }> {
    if (typeof id !== 'string' || !/^drive:[a-f0-9]{24}$/.test(id) || typeof kind !== 'string' || !['short', 'extended', 'abort'].includes(kind)) {
      throw new BadRequestException('Choose one drive and a supported self-test.');
    }
    return this.call<{ accepted: boolean; message: string }>('/v1/drives/test', { id, kind }).then((result) => {
      if (result.accepted === true) this.drives.invalidate();
      return result;
    });
  }

  async orbisPower(action: unknown) {
    if (action !== 'suspend' && action !== 'restart' && action !== 'shutdown' && action !== 'poweroff')
      throw new BadRequestException('Unknown power action.');
    const receipt = await this.call<unknown>('/v1/orbis/power', { action });
    if (!isRecord(receipt) || receipt.state !== 'accepted' || receipt.action !== action)
      throw new ServiceUnavailableException('The host did not confirm acceptance. Check Orbis before trying again.');
    return { state: 'accepted', action };
  }

  /** Only servers made by Orbis Setup bring what this needs. Older hosts do not know the question. */
  async ssh(): Promise<SshAccess> {
    const answer = await this.call<unknown>('/v1/ssh').catch((error: unknown) => {
      if (error instanceof HttpException && error.getStatus() === 404) return { available: false };
      throw error;
    });
    return sshAccess(answer);
  }

  async changeSsh(enabled: boolean): Promise<SshAccess> {
    return sshAccess(await this.call<unknown>('/v1/ssh', { enabled }));
  }

  async restartStatus(): Promise<HostRestartStatus> {
    try {
      return await this.call<HostRestartStatus>('/v1/restart');
    } catch (error) {
      return {
        available: false,
        reason: error instanceof HttpException ? error.message : 'Server restart status is unavailable.',
        job: null,
      };
    }
  }

  restartPlan(): Promise<HostRestartPlan> {
    return this.call<HostRestartPlan>('/v1/restart/plan', {});
  }

  restartApply(planId: unknown): Promise<{ jobId: string; state: 'restarting' }> {
    if (typeof planId !== 'string' || !PLAN_ID.test(planId)) {
      throw new BadRequestException('Review the server restart before confirming.');
    }
    return this.call('/v1/restart/apply', { planId });
  }

  packageChangelog(name: unknown): Promise<HostPackageChangelog> {
    if (typeof name !== 'string' || name.length > 180 || !PACKAGE_NAME.test(name)) {
      throw new BadRequestException('Choose a valid package name.');
    }
    return this.call<HostPackageChangelog>(`/v1/packages/changelog?name=${encodeURIComponent(name)}`);
  }

  packageJob(): Promise<HostPackageJobStatus> {
    return this.call<HostPackageJobStatus>('/v1/packages/job').then((status) => {
      if (status.job?.kind === 'smart-tools' && status.job.state === 'complete') this.drives.invalidate();
      return status;
    });
  }

  packageSetup(): Promise<{ jobId: string; state: string }> {
    return this.call('/v1/packages/setup', {});
  }

  packageRefresh(): Promise<{ jobId: string; state: string }> {
    return this.call('/v1/packages/refresh', {});
  }

  packagePlan(names: string[] | 'all'): Promise<HostPackagePlan> {
    const wanted = names === 'all' ? null : new Set(names);
    if (
      names !== 'all' &&
      (names.length < 1 ||
        names.length > MAX_PACKAGES ||
        !names.every((name) => typeof name === 'string' && name.length <= 180 && PACKAGE_NAME.test(name)) ||
        wanted?.size !== names.length)
    ) {
      throw new BadRequestException(`Choose 1 to ${MAX_PACKAGES} distinct host packages.`);
    }
    const body = names === 'all' ? { fullUpgrade: true } : { names };
    return this.call<Omit<HostPackagePlan, 'expiresAt'> & { expiresAt?: number }>('/v1/packages/plan', body).then((plan) => {
      // Earlier v1 helpers omit the deadline but use the same fifteen-minute lifetime.
      const expiresAt = plan.expiresAt === undefined ? plan.createdAt + PACKAGE_PLAN_TTL_SECONDS : plan.expiresAt;
      if (
        !PLAN_ID.test(plan.planId) ||
        typeof plan.createdAt !== 'number' ||
        !Number.isFinite(plan.createdAt) ||
        plan.createdAt <= 0 ||
        typeof expiresAt !== 'number' ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= plan.createdAt ||
        expiresAt - plan.createdAt > PACKAGE_PLAN_TTL_SECONDS ||
        !Array.isArray(plan.selected) ||
        !plan.selected.length ||
        (wanted && plan.selected.length !== wanted.size) ||
        new Set(plan.selected.map((item) => item?.name)).size !== plan.selected.length ||
        !plan.selected.every((item) => typeof item?.name === 'string' && (wanted ? wanted.has(item.name) : item.ready === true)) ||
        !Array.isArray(plan.operations)
      ) {
        throw new ServiceUnavailableException('The host returned an invalid package review. No packages were changed.');
      }
      return { ...plan, expiresAt };
    });
  }

  packageApply(planId: unknown): Promise<{ jobId: string; state: string }> {
    if (typeof planId !== 'string' || !PLAN_ID.test(planId)) {
      throw new BadRequestException('Choose a valid reviewed package plan.');
    }
    return this.call<{ jobId: string; state: string }>('/v1/packages/apply', { planId });
  }

  async plan(tag: unknown, reviewedDowngrade = false, returnToStable = false): Promise<HostUpdatePlan> {
    if (!isPublishedOrbisReleaseTag(tag)) {
      throw new BadRequestException('Choose a valid Orbis release tag.');
    }
    const channel = await this.channels.read();
    if (process.env.ORBIS_INTERNAL_BUILD) throw new BadRequestException('Internal builds use the local update feed.');
    const installed = process.env.ORBIS_VERSION;
    if (returnToStable) {
      if (channel.channel !== 'nightly' || !isStableOrbisReleaseTag(tag))
        throw new BadRequestException('Review a Stable installation before changing channels.');
    } else if (!releaseAllowedOnChannel(tag, channel.channel))
      throw new BadRequestException('Choose a release available on the selected update channel.');
    if (reviewedDowngrade && !downgradeAllowedOnChannel(tag, installed, channel.channel))
      throw new BadRequestException('Choose an allowed earlier release on this update channel.');
    if (channel.channel === 'nightly' || returnToStable) await this.requireChannelSupport();
    if (!reviewedDowngrade) {
      if (!installed || !valid(installed)) {
        throw new BadRequestException('The installed Orbis version could not be verified. No update was started.');
      }
      if (!valid(tag) || !gt(tag, installed)) {
        throw new BadRequestException('Use the downgrade review to install an earlier Orbis release.');
      }
    }
    return this.call<HostUpdatePlan>('/v1/plan', { tag, ...(returnToStable ? { returnToStable: true } : {}) }).then((plan) => {
      if (
        typeof plan.planId !== 'string' ||
        !PLAN_ID.test(plan.planId) ||
        (plan.backupPolicy !== undefined && plan.backupPolicy !== 'none' && plan.backupPolicy !== 'automatic') ||
        (plan.backupPolicy === 'none' && (plan.snapshotBytes !== 0 || plan.appsMustBeStopped !== false))
      ) {
        throw new ServiceUnavailableException('The Orbis host service returned an invalid update plan.');
      }
      for (const [id, previous] of this.plans) if (previous.expiresAt < Date.now()) this.plans.delete(id);
      if (this.plans.size >= 32) this.plans.delete(this.plans.keys().next().value as string);
      this.plans.set(plan.planId, {
        downgrade: reviewedDowngrade,
        returnToStable,
        revision: channel.revision,
        expiresAt: Date.now() + 15 * 60_000,
      });
      return plan;
    });
  }

  private async reviewedPlanId(planId: unknown, reviewedDowngrade = false, returnToStable = false) {
    if (typeof planId !== 'string' || !PLAN_ID.test(planId)) {
      throw new BadRequestException('Create a new update plan first.');
    }
    const plan = this.plans.get(planId);
    if (
      !plan ||
      plan.expiresAt < Date.now() ||
      plan.downgrade !== reviewedDowngrade ||
      plan.returnToStable !== returnToStable ||
      plan.revision !== (await this.channels.read()).revision
    ) {
      throw new BadRequestException('Create a new update or downgrade review before continuing.');
    }
    if (plan.waiting) {
      const { job } = await this.status();
      if (job?.id !== planId || job.backupId !== plan.waiting || job.phase !== 'backup-failed' || job.state !== 'failed')
        throw new BadRequestException('This update was already requested.');
    }
    return planId;
  }

  async download(id: unknown) {
    const planId = await this.reviewedPlanId(id);
    return this.call('/v1/download', { planId });
  }

  async apply(id: unknown, reviewedDowngrade = false, returnToStable = false, skipBackup = false) {
    const planId = await this.reviewedPlanId(id, reviewedDowngrade, returnToStable);
    const backup = !skipBackup && this.config?.get('userSettings').backupBeforeOrbisUpdate === true;
    const plan = this.plans.get(planId);
    if (!plan) throw new BadRequestException('This update was already requested.');
    this.plans.delete(planId);
    try {
      const accepted = await this.call<{ jobId: string; state: string; phase?: string; backupId?: string }>(
        backup ? '/v1/update-backup/apply' : '/v1/apply',
        { planId },
      );
      if (accepted.backupId) this.plans.set(planId, { ...plan, waiting: accepted.backupId });
      void followUpdate(notifyClientStatusChanged).then(notifyClientStatusChanged);
      return accepted;
    } catch (error) {
      if (backup && error instanceof HttpException && [404, 422].includes(error.getStatus())) {
        this.plans.set(planId, plan);
        throw new UpdateBackupFailed(
          error.getStatus() === 404 ? 'This server cannot back up before updating Orbis. Update its host service first.' : error.message,
        );
      }
      throw error;
    }
  }

  cancel(jobId: unknown) {
    if (typeof jobId !== 'string' || !PLAN_ID.test(jobId)) throw new BadRequestException('Choose the update that is backing up.');
    return this.call<{ jobId: string; state: 'cancelled' }>('/v1/update-backup/cancel', { jobId });
  }

  recover(jobId: unknown): Promise<{ jobId: string; state: string }> {
    if (typeof jobId !== 'string' || !PLAN_ID.test(jobId)) {
      throw new BadRequestException('Choose an interrupted update job.');
    }
    return this.call('/v1/recover', { jobId });
  }
}
