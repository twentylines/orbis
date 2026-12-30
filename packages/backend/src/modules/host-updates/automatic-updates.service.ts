import type { UpdatePreferences } from '../cluster/cluster-group.schema';
import { isRecord } from '@/common/values';
import { absent, isPrivateDirectory, readPrivateFile, isMissing } from '@/common/read-private-file';
import { AppHeldException } from '@/common/app-changes';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { syncHash, type SyncValues, type SyncCategory } from '../cluster/cluster-sync.schema';
import { type } from 'arktype';
import { gt, valid } from 'semver';
import { releaseAllowedOnChannel } from '@runtipi/common/schemas/orbis-release-channel';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { MonitoringActivityService } from '@/core/monitoring/monitoring-activity.service';
import { enterBackupMutation } from '@/common/backup-maintenance';
import { backupDiskActive } from '@/common/backup-disk';
import { castAppUrn } from '@/common/helpers/app-helpers';
import { AppsRepository } from '../apps/apps.repository';
import { MarketplaceService } from '../marketplace/marketplace.service';
import { AppAccessRequired } from '../app-lifecycle/handlers/update-app.handler';
import { AppLifecycleService } from '../app-lifecycle/app-lifecycle.service';
import { OrbisReleaseService } from '../system/orbis-release.service';
import { OrbisReleaseChannelsService } from '../system/orbis-release-channels.service';
import { busyHost, isSettled } from './host-settled';
import { HostUpdatesService, UpdateBackupFailed, MAX_PACKAGES, type HostUpdateStatus } from './host-updates.service';
import {
  automaticUpdateStateSchema,
  automaticScheduleRequestSchema,
  automaticScheduleRevisionSchema,
  automaticAppLimit,
  dailyUpdateSlot,
  parseAppUpdateRule,
  parseAutomaticSettings,
  type AutomaticUpdateAttempt,
  type AutomaticUpdateState,
  systemUpdateSettingsSchema,
  systemUpdateStateSchema,
  type SystemUpdateState,
} from './automatic-updates.model';
import {
  legacyScheduleProjection,
  readAutomaticSchedulePolicy,
  readAutomaticSchedulePending,
  beginAutomaticScheduleSave,
  finishAutomaticScheduleSave,
  schedulePolicyFor,
  type AutomaticSchedulePolicy,
} from './automatic-schedule-policy';
import { writePrivateFile } from '@/common/write-private-file';
import { syncExactDirectory } from '@/common/sync-directory';

const backupStopped = (job: HostUpdateStatus['job']) =>
  job?.state === 'failed' && (job.phase === 'backup-failed' || job.phase === 'backup-cancelled');
const skippedBackup = (reason: string) => `Orbis was not updated. ${spoken(reason)} Orbis will try again at the next scheduled check.`;
const QUIET_MS = 10 * 60_000;
const SYSTEM_WAIT_MS = 60 * 60_000;
const normalApp = new Set(['running', 'stopped']);
const stableApp = new Set(['running', 'stopped', 'missing']);
const appCapacityReason = 'Automatic app update tracking reached the 256-app limit. Review installed apps and retained update history.';
const appWarningRecord = { version: 1 as const, reason: 'capacity' as const };
type AppWarningChange = 'capacity-warning' | 'clear-app-warning';
type AppStateMutation = ((next: AutomaticUpdateState) => void) | ((next: AutomaticUpdateState) => AppWarningChange | undefined);

function validTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 100) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}
const spoken = (text: string) => {
  const line = text.trim().slice(0, 180);
  return /[.!?]$/.test(line) ? line : `${line}.`;
};
const forgetSystemRun = (next: SystemUpdateState) =>
  Object.assign(next, { attempt: null, phase: null, settingsRevision: null, policyRevision: null });

@Injectable()
export class AutomaticUpdatesService implements OnModuleInit, OnModuleDestroy {
  private state: AutomaticUpdateState;
  private loading?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private pending?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private storageError: string | null = null;
  private appPauseReason: string | null = null;
  private systemError: string | null = null;
  private schedulePolicy: AutomaticSchedulePolicy | null = null;
  private policyLoaded = false;
  private storedStateExists = false;
  private storedSystemExists = false;
  private system: SystemUpdateState = {
    version: 1,
    revision: 0,
    enabled: false,
    phase: null,
    settingsRevision: null,
    policyRevision: null,
    attempt: null,
    pauseReason: null,
  };
  private systemJobLostAt: number | null = null;
  private readonly startedAt = Date.now();

  constructor(
    private readonly config: ConfigurationService,
    private readonly host: HostUpdatesService,
    private readonly releases: OrbisReleaseService,
    private readonly activity: MonitoringActivityService,
    private readonly apps: AppsRepository,
    private readonly marketplace: MarketplaceService,
    private readonly lifecycle: AppLifecycleService,
    private readonly logger: LoggerService,
    private readonly channels: OrbisReleaseChannelsService,
  ) {
    this.state = {
      version: 1,
      revision: 0,
      settings: { orbis: { enabled: false, mode: 'idle' }, schedule: { time: '03:00', timezone: this.serverTimezone() } },
      rules: {},
      apps: {},
      orbis: null,
      pauseReason: null,
    };
  }

  private serverTimezone() {
    const configured = this.config.get('userSettings').timeZone;
    if (validTimezone(configured)) return configured;
    try {
      const system = new Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (validTimezone(system)) return system;
    } catch {
      // A server without usable system timezone data still has a deterministic daily schedule.
    }
    return 'UTC';
  }
  private effectiveSchedule(time = this.state.settings.schedule.time) {
    return { time, timezone: this.serverTimezone() };
  }
  private effectiveCoreSchedule() {
    return this.effectiveSchedule(this.schedulePolicy?.orbis.time);
  }
  private effectiveSystemSchedule() {
    const time = this.schedulePolicy?.system.time;
    return time ? this.effectiveSchedule(time) : null;
  }
  private serverTime(timezone: string) {
    return { now: Date.now(), timezone };
  }

  async onModuleInit() {
    await this.load();
    this.ensureTimer();
  }
  onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }
  private file(name = 'settings.json') {
    return path.join(this.config.get('directories').dataDir, 'state', 'automatic-updates', name);
  }
  private systemFile() {
    return this.file('system.json');
  }
  private scheduleFile() {
    return this.file('schedule-policy.json');
  }
  private appWarningFile() {
    return this.file('app-capacity-warning.json');
  }
  private async appWarningRecord() {
    const directory = await fs.lstat(path.dirname(this.appWarningFile())).catch(absent);
    if (!directory) return null;
    if (!isPrivateDirectory(directory)) throw new Error('Unsafe app warning directory');
    const record = await readPrivateFile(this.appWarningFile(), { maximum: 128, exact: true }).catch(absent);
    if (record && record.bytes.toString().trim() !== JSON.stringify(appWarningRecord)) throw new Error('Invalid app warning record');
    return record?.info;
  }
  private async readAppWarning() {
    try {
      this.appPauseReason = (await this.appWarningRecord()) ? appCapacityReason : null;
    } catch {
      this.appPauseReason = 'The automatic app warning could not be read safely. Review automatic update settings before enabling the default.';
    }
  }
  private async saveAppWarning() {
    await this.appWarningRecord();
    await this.persist(appWarningRecord, this.appWarningFile());
  }
  private async clearAppWarning() {
    const previous = await this.appWarningRecord();
    if (!previous) return;
    const current = await fs.lstat(this.appWarningFile(), { bigint: true });
    if (previous.dev !== current.dev || previous.ino !== current.ino || previous.ctimeNs !== current.ctimeNs) throw new Error('App warning changed');
    await fs.unlink(this.appWarningFile());
    await syncExactDirectory(path.dirname(this.appWarningFile()));
  }
  private load() {
    this.loading ??= Promise.all([this.readStored(), this.readSystemStored(), this.readAppWarning()]).then(async () => {
      await this.loadSchedulePolicy();
      this.policyLoaded = true;
    });
    return this.loading;
  }
  private async loadSchedulePolicy() {
    if (this.storageError) return;
    try {
      if (await readAutomaticSchedulePending(`${this.scheduleFile()}.pending`)) throw new Error('A schedule save was interrupted');
      const policy = await readAutomaticSchedulePolicy(this.scheduleFile());
      this.schedulePolicy = policy;
      if (policy) {
        if (!this.storedStateExists || (!this.storedSystemExists && !this.systemError))
          throw new Error('Independent schedule policy has no legacy binding');
        const coreCurrent = policy.orbis.revision === this.state.revision;
        const systemCurrent = policy.system.revision === this.system.revision;
        this.state.settings.orbis.enabled = coreCurrent && !this.state.pauseReason && policy.orbis.enabled;
        this.system.enabled = !this.systemError && systemCurrent && !this.system.pauseReason && policy.system.enabled && policy.system.time !== null;
        if (!coreCurrent) this.state.pauseReason ??= 'Orbis update settings changed outside this schedule. Review and enable the schedule again.';
        if (!systemCurrent) this.system.pauseReason ??= 'System update settings changed outside this schedule. Review and enable the schedule again.';
      } else if (this.system.enabled) {
        this.system.enabled = false;
        this.system.revision++;
        this.system.pauseReason = 'Choose and save a system update time before enabling automatic system updates.';
      }
      if (!this.systemError && (policy || this.storedStateExists || this.storedSystemExists)) {
        await this.persistSchedules(this.state, this.system, 'both');
      }
    } catch {
      this.storageError =
        'Independent update schedules could not be verified safely. Automatic updates are disabled; review the saved schedule policy.';
      this.state.settings.orbis.enabled = false;
      this.system.enabled = false;
      this.logger.warn(this.storageError);
    }
  }
  private async followBackup(startup = false) {
    const previous = this.state.orbis;
    if (!previous?.jobId || (!previous.backupId && !(startup && previous.state === 'applying')) || !['applying', 'accepted'].includes(previous.state))
      return false;
    const status = await this.host.status();
    if (!status.available) return !!previous.backupId;
    const job = status.job;
    if (job?.id !== previous.jobId || (previous.backupId && job.backupId && previous.backupId !== job.backupId)) return false;
    if (backupStopped(job)) {
      await this.change((next) => {
        if (next.orbis?.jobId !== job.id || next.orbis.state !== previous.state) return;
        next.orbis.state = 'failed';
        next.orbis.message = skippedBackup(job.message || 'The backup could not finish.');
      }, !startup);
      return true;
    }
    if (job.state !== 'running') return false;
    if (job.backupId !== previous.backupId) {
      await this.change((next) => {
        if (next.orbis?.jobId !== job.id || next.orbis.state !== previous.state) return;
        next.orbis.state = 'accepted';
        next.orbis.message = job.backupId ? 'Backing up apps and settings in Memory Lane.' : 'The host accepted the Orbis update.';
        if (job.backupId) next.orbis.backupId = job.backupId;
        else delete next.orbis.backupId;
      }, !startup);
    }
    return true;
  }
  private async readStored() {
    try {
      const { bytes } = await readPrivateFile(this.file(), { maximum: 256 * 1024 });
      const parsed = automaticUpdateStateSchema(JSON.parse(bytes.toString()));
      if (parsed instanceof type.errors) throw new Error('Invalid automatic update settings');
      this.state = parsed;
      this.storedStateExists = true;
      const previous = this.state.orbis;
      const interrupted = previous && ['checking', 'planning', 'applying', 'accepted'].includes(previous.state);
      if (interrupted) {
        const done = previous?.targetTag === process.env.ORBIS_VERSION && ['applying', 'accepted'].includes(previous.state);
        if (!done && (await this.followBackup(true))) return;
        await this.change((next) => {
          if (!next.orbis) return;
          next.orbis.state = done ? 'complete' : 'interrupted';
          next.orbis.message = done ? 'Orbis updated successfully.' : 'An earlier automatic update needs review in Updates.';
          if (!done) {
            next.settings.orbis.enabled = false;
            next.pauseReason = next.orbis.message;
            next.revision++;
          }
        }, false);
      }
    } catch (error) {
      if (isMissing(error)) return;
      this.storageError = 'Automatic update settings could not be read safely. Automatic updates are disabled.';
      this.state.settings.orbis.enabled = false;
      this.state.rules = {};
      this.logger.warn(this.storageError);
    }
  }

  private async readSystemStored() {
    try {
      const { bytes } = await readPrivateFile(this.systemFile(), { maximum: 16 * 1024 });
      const parsed = systemUpdateStateSchema(JSON.parse(bytes.toString()));
      if (parsed instanceof type.errors) throw new Error('Invalid system update settings');
      this.system = parsed;
      this.storedSystemExists = true;
      if (parsed.attempt && ['checking', 'planning', 'applying'].includes(parsed.attempt.state)) {
        await this.changeSystem((next) => {
          if (!next.attempt) return;
          next.attempt.state = 'interrupted';
          next.attempt.message = 'An earlier automatic system update needs review in Updates.';
          next.enabled = false;
          next.pauseReason = next.attempt.message;
          next.revision++;
        }, false);
      }
    } catch (error) {
      if (isMissing(error)) return;
      this.systemError = 'System update settings could not be read safely. Automatic system updates are disabled.';
      this.system.enabled = false;
      this.logger.warn(this.systemError);
    }
  }

  private async persist(next: AutomaticUpdateState | SystemUpdateState | typeof appWarningRecord | AutomaticSchedulePolicy, file = this.file()) {
    const directory = path.dirname(file);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (!isPrivateDirectory(await fs.lstat(directory))) throw new Error('Unsafe automatic update directory');
    await writePrivateFile(file, `${JSON.stringify(next)}\n`);
  }
  private async persistSchedules(
    state: AutomaticUpdateState,
    system: SystemUpdateState,
    changed: 'apps' | 'system' | 'both',
    override: { orbisTime?: string; systemTime?: string } = {},
  ) {
    const next = schedulePolicyFor(state, system, this.schedulePolicy, override);
    const previous = await readAutomaticSchedulePolicy(this.scheduleFile());
    if (JSON.stringify(previous) !== JSON.stringify(this.schedulePolicy)) throw new Error('Independent schedule policy changed outside this process');
    const legacy = legacyScheduleProjection(state, system);
    const changedPolicy = JSON.stringify(next) !== JSON.stringify(previous);
    if (await readAutomaticSchedulePending(`${this.scheduleFile()}.pending`)) throw new Error('A schedule save was interrupted');
    const pending = changedPolicy ? await beginAutomaticScheduleSave(`${this.scheduleFile()}.pending`, next) : null;
    if (changed !== 'system' || !this.storedStateExists) {
      await this.persist(legacy.apps);
      this.storedStateExists = true;
    }
    if ((changed !== 'apps' || !this.storedSystemExists) && !this.systemError) {
      await this.persist(legacy.system, this.systemFile());
      this.storedSystemExists = true;
    }
    if (changedPolicy) await this.persist(next, this.scheduleFile());
    if (pending && JSON.stringify(await readAutomaticSchedulePolicy(this.scheduleFile())) !== JSON.stringify(next))
      throw new Error('Committed schedule policy changed before release');
    if (pending && !(await finishAutomaticScheduleSave(`${this.scheduleFile()}.pending`, pending)))
      this.logger.warn('The schedule is committed; its cleanup marker may require review after a power failure.');
    this.schedulePolicy = next;
  }
  private async write(save: () => Promise<void>, requireLoaded = true) {
    if (requireLoaded) await this.load();
    const run = this.writes
      .catch(() => undefined)
      .then(async () => {
        try {
          await save();
        } finally {
          this.ensureTimer();
        }
      });
    this.writes = run;
    return run;
  }
  private change(mutate: AppStateMutation, requireLoaded = true, orbisTime?: string) {
    return this.write(async () => {
      if (this.storageError) throw new ServiceUnavailableException(this.storageError);
      const next = structuredClone(this.state);
      const warning = mutate(next);
      if (!automaticUpdateStateSchema.allows(next)) throw new ConflictException('Automatic update state needs review before it can be saved.');
      if (warning === 'clear-app-warning') {
        try {
          await this.clearAppWarning();
        } catch {
          throw new ServiceUnavailableException('The app warning could not be cleared safely. Update preferences were not changed.');
        }
      }
      try {
        if (this.policyLoaded) await this.persistSchedules(next, this.system, 'apps', { orbisTime });
        else await this.persist(next);
      } catch {
        this.storageError = 'Automatic update settings could not be saved safely. Automatic updates are disabled.';
        this.state.settings.orbis.enabled = false;
        this.state.rules = {};
        this.ensureTimer();
        throw new ServiceUnavailableException(this.storageError);
      }
      this.state = next;
      if (warning === 'clear-app-warning') this.appPauseReason = null;
      if (warning === 'capacity-warning') {
        this.appPauseReason = appCapacityReason;
        try {
          await this.saveAppWarning();
        } catch {
          throw new ServiceUnavailableException('The app default is off, but its warning could not be saved. Review automatic update settings.');
        }
      }
    }, requireLoaded);
  }
  private changeSystem(mutate: (next: SystemUpdateState) => void, requireLoaded = true, systemTime?: string) {
    return this.write(async () => {
      if (this.systemError) throw new ServiceUnavailableException(this.systemError);
      const next = structuredClone(this.system);
      mutate(next);
      try {
        if (this.policyLoaded) await this.persistSchedules(this.state, next, 'system', { systemTime });
        else await this.persist(next, this.systemFile());
      } catch {
        this.systemError = 'System update settings could not be saved safely. Automatic system updates are disabled.';
        this.system.enabled = false;
        this.storageError = 'An independent schedule save could not finish safely. Automatic updates are paused for local policy review.';
        this.state.settings.orbis.enabled = false;
        throw new ServiceUnavailableException(this.systemError);
      }
      this.system = next;
    }, requireLoaded);
  }
  private ensureTimer() {
    if (!this.policyLoaded) return;
    const enabled =
      this.state.settings.orbis.enabled ||
      this.state.settings.apps?.enabled ||
      (!this.systemError && (this.system.enabled || this.system.attempt?.state === 'accepted')) ||
      Object.values(this.state.rules).some((rule) => rule.mode !== 'disabled');
    if (this.stopped || this.storageError || !enabled || this.config.get('demoMode')) {
      clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    if (!this.timer) {
      this.timer = setInterval(() => void this.tick(), 60_000);
      this.timer.unref();
    }
  }
  async read() {
    await this.load();
    await this.followBackup();
    const schedule = this.effectiveSchedule();
    return {
      settings: { ...structuredClone(this.state.settings), schedule },
      revision: this.state.revision,
      capabilities: ['independent-schedules.v1'],
      orbisSchedule: this.effectiveCoreSchedule(),
      appRules: structuredClone(this.state.rules),
      serverTime: this.serverTime(schedule.timezone),
      available: !this.storageError,
      ...(this.storageError ? { reason: this.storageError } : {}),
      pauseReason: [this.state.pauseReason, this.appPauseReason].filter(Boolean).join(' ') || null,
      lastAttempt: this.state.orbis,
    };
  }
  async update(raw: unknown) {
    const body = isRecord(raw) ? (raw as Record<string, unknown>) : undefined;
    const { orbisSchedule, expectedRevision, ...legacy } = body ?? {};
    if (orbisSchedule !== undefined && !automaticScheduleRequestSchema.allows(orbisSchedule))
      throw new BadRequestException('Choose a valid Orbis update time.');
    if (expectedRevision !== undefined && !automaticScheduleRevisionSchema.allows(expectedRevision))
      throw new BadRequestException('Refresh update settings before saving.');
    const schedule = body?.schedule;
    const settings = parseAutomaticSettings(isRecord(schedule) ? { ...legacy, schedule: { ...schedule, timezone: this.serverTimezone() } } : raw);
    if (this.config.get('demoMode')) throw new BadRequestException('Automatic updates are unavailable in demo mode.');
    const explicitApps = settings.apps !== undefined;
    const installed = settings.apps?.enabled ? await this.storeAppUrns() : undefined;
    await this.change(
      (next) => {
        if (expectedRevision !== undefined && expectedRevision !== next.revision)
          throw new BadRequestException('Update settings changed. Reload them before saving again.');
        if (installed) {
          this.pruneOrphanChecks(next, installed);
          if (this.appCapacityExceeded(next, installed))
            throw new BadRequestException(
              'Automatic app updates support 256 retained apps. Review installed apps and earlier update attempts first.',
            );
        }
        if (settings.apps === undefined && next.settings.apps !== undefined) settings.apps = { ...next.settings.apps };
        const warning = explicitApps && settings.apps?.enabled ? ('clear-app-warning' as const) : undefined;
        if (
          JSON.stringify(next.settings) === JSON.stringify(settings) &&
          (orbisSchedule === undefined || (orbisSchedule as { time: string }).time === this.effectiveCoreSchedule().time)
        )
          return warning;
        if (settings.orbis.enabled && !next.settings.orbis.enabled) {
          next.orbis = null;
          next.pauseReason = null;
        }
        if (next.orbis && ['checking', 'planning', 'deferred'].includes(next.orbis.state)) next.orbis = null;
        next.settings = settings;
        next.revision++;
        return warning;
      },
      true,
      (orbisSchedule as { time: string } | undefined)?.time,
    );
    return this.read();
  }
  async resetOrbisPreferences() {
    await this.change(
      (next) => {
        next.settings.orbis = { enabled: false, mode: 'idle' };
        next.orbis = null;
        next.pauseReason = null;
        next.revision++;
      },
      true,
      '03:00',
    );
    await this.changeSystem((next) => {
      forgetSystemRun(next);
      next.enabled = false;
      next.pauseReason = null;
      next.revision++;
    });
  }

  async readSystem() {
    await this.load();
    const reason = this.systemError ?? this.storageError;
    const shared = this.effectiveSchedule();
    const unsupported = this.systemUnsupported(await this.host.status());
    return {
      settings: { enabled: this.system.enabled, schedule: this.effectiveSystemSchedule() },
      revision: this.system.revision,
      capabilities: ['independent-schedules.v1'],
      shared,
      serverTime: this.serverTime(shared.timezone),
      available: !reason,
      ...(reason ? { reason } : {}),
      unsupported,
      pauseReason: this.system.pauseReason,
      lastAttempt: this.system.attempt,
    };
  }
  /** Why a schedule cannot work on this server at all. */
  private systemUnsupported(status: HostUpdateStatus) {
    if (status.automaticPackages?.available) return null;
    return status.automaticPackages?.reason ?? status.reason ?? 'Update the Orbis host service to enable automatic system updates.';
  }
  async updateSystem(raw: unknown) {
    const settings = systemUpdateSettingsSchema(raw);
    if (settings instanceof type.errors) throw new BadRequestException('Choose whether automatic system updates are enabled and a valid daily time.');
    if (this.config.get('demoMode')) throw new BadRequestException('Automatic updates are unavailable in demo mode.');
    await this.load();
    if (this.storageError) throw new ServiceUnavailableException(this.storageError);
    const revision = this.system.revision;
    if (settings.expectedRevision !== undefined && settings.expectedRevision !== revision)
      throw new BadRequestException('System update settings changed. Reload them before saving again.');
    const configuredTime = settings.schedule?.time ?? this.schedulePolicy?.system.time;
    if (settings.enabled && !configuredTime)
      throw new BadRequestException('Choose and save a system update time before enabling automatic system updates.');
    const settingsRevision = this.state.revision;
    if (settings.enabled) {
      const unsupported = this.systemUnsupported(await this.host.status());
      if (unsupported) throw new BadRequestException(unsupported);
    }
    await this.changeSystem(
      (next) => {
        if (next.revision !== revision || (settings.enabled && this.state.revision !== settingsRevision))
          throw new BadRequestException('System update settings changed. Reload them before saving again.');
        if (settings.enabled) {
          next.pauseReason = null;
          if (!next.attempt || !['accepted', 'applying', 'planning', 'checking'].includes(next.attempt.state)) forgetSystemRun(next);
        }
        next.enabled = settings.enabled;
        next.revision++;
      },
      true,
      settings.schedule?.time,
    );
    return this.readSystem();
  }
  private appUrn(raw: unknown) {
    if (typeof raw !== 'string' || raw.length > 180) throw new BadRequestException('Choose an installed app.');
    try {
      return castAppUrn(raw);
    } catch {
      throw new BadRequestException('Choose an installed app.');
    }
  }
  private appRule(urn: string, state = this.state) {
    return state.rules[urn] ?? { mode: state.settings.apps?.enabled && !urn.endsWith(':_user') ? ('global' as const) : ('disabled' as const) };
  }
  private async storeAppUrns() {
    const installed = new Set<string>();
    for (const app of await this.apps.getApps()) {
      const urn = `${app.appName}:${app.appStoreSlug}`;
      if (!urn.endsWith(':_user')) installed.add(this.appUrn(urn));
    }
    return installed;
  }
  private pruneOrphanChecks(next: AutomaticUpdateState, installed: Set<string>) {
    for (const [urn, attempt] of Object.entries(next.apps))
      if (
        !installed.has(urn) &&
        next.rules[urn] === undefined &&
        attempt.targetVersion === undefined &&
        attempt.targetTag === undefined &&
        attempt.jobId === undefined &&
        (attempt.state === 'no-update' || attempt.state === 'failed' || attempt.state === 'deferred')
      )
        delete next.apps[urn];
  }
  private appCapacityExceeded(next: AutomaticUpdateState, installed: Set<string>) {
    return installed.size > automaticAppLimit || new Set([...installed, ...Object.keys(next.apps)]).size > automaticAppLimit;
  }
  private async reconcileAppCapacity(installed: Set<string>) {
    const next = structuredClone(this.state);
    this.pruneOrphanChecks(next, installed);
    const pause = next.settings.apps?.enabled && this.appCapacityExceeded(next, installed);
    if (Object.keys(next.apps).length === Object.keys(this.state.apps).length && !pause) return;
    await this.change((current) => {
      this.pruneOrphanChecks(current, installed);
      if (current.settings.apps?.enabled && this.appCapacityExceeded(current, installed)) {
        current.settings.apps = { enabled: false };
        current.revision++;
        return 'capacity-warning';
      }
    });
  }
  private async recordAppAttempt(
    urn: string,
    revision: number,
    attempt: (previous: AutomaticUpdateAttempt | undefined) => AutomaticUpdateAttempt | undefined,
  ) {
    if (
      !this.state.apps[urn] &&
      Object.keys(this.state.apps).length >= automaticAppLimit &&
      this.appPauseReason === appCapacityReason &&
      !this.state.settings.apps?.enabled
    )
      return false;
    let recorded = false;
    await this.change((next) => {
      if (next.revision !== revision || this.stopped) return;
      if (!next.apps[urn] && Object.keys(next.apps).length >= automaticAppLimit) {
        if (next.settings.apps?.enabled) {
          next.settings.apps = { enabled: false };
          next.revision++;
        }
        return 'capacity-warning';
      }
      const value = attempt(next.apps[urn]);
      if (value) {
        next.apps[urn] = value;
        recorded = true;
      }
    });
    return recorded;
  }
  async readApp(raw: unknown) {
    await this.load();
    const urn = this.appUrn(raw);
    const app = await this.apps.getAppByUrn(urn);
    const reason =
      this.storageError ??
      (app ? (urn.endsWith(':_user') ? 'Custom apps do not support scheduled store updates.' : null) : 'This app is no longer installed.');
    const shared = this.effectiveSchedule();
    return {
      rule: this.appRule(urn),
      shared,
      serverTime: this.serverTime(shared.timezone),
      available: !reason,
      ...(reason ? { reason } : {}),
      lastAttempt: this.state.apps[urn] ?? null,
    };
  }
  async updateApp(raw: unknown, body: unknown) {
    const urn = this.appUrn(raw);
    const rule = parseAppUpdateRule(body);
    if (this.config.get('demoMode')) throw new BadRequestException('Automatic updates are unavailable in demo mode.');
    if (rule.mode !== 'disabled' && (!(await this.apps.getAppByUrn(urn)) || urn.endsWith(':_user')))
      throw new BadRequestException('Choose an installed store app.');
    await this.change((next) => {
      if (JSON.stringify(next.rules[urn]) === JSON.stringify(rule)) return;
      if (!next.rules[urn] && Object.keys(next.rules).length >= automaticAppLimit) throw new BadRequestException('Too many app schedules.');
      next.rules[urn] = rule;
      if (!['applying', 'accepted'].includes(next.apps[urn]?.state ?? '')) delete next.apps[urn];
      next.revision++;
    });
    return this.readApp(urn);
  }

  private groupSettings(state: AutomaticUpdateState): UpdatePreferences {
    const rules = Object.keys(state.rules)
      .filter((urn) => !urn.endsWith(':_user'))
      .sort();
    const values = this.syncProjection(rules, state);
    return {
      'orbis-updates': values['orbis-updates'],
      'app-updates': { enabled: state.settings.apps?.enabled ?? false, rules: values['app-updates'] },
      schedules: {
        time: values.schedules.time,
        orbis: this.effectiveCoreSchedule().time,
        apps: values.schedules.apps.filter((rule) => rule.mode === 'custom'),
      },
    };
  }

  async equalSnapshot() {
    await this.load();
    await this.writes;
    if (this.storageError) throw new ServiceUnavailableException('Automatic update settings are unavailable for sync.');
    return this.groupSettings(this.state);
  }

  async applyEqual(changes: Partial<UpdatePreferences>, before: UpdatePreferences) {
    if (this.config.get('demoMode')) throw new BadRequestException('Settings sync is unavailable in demo mode.');
    const installed = changes['app-updates']?.enabled ? await this.storeAppUrns() : undefined;
    await this.change(
      (next) => {
        if (syncHash(this.groupSettings(next)) !== syncHash(before)) throw new ConflictException('Update settings changed locally.');
        const orbis = changes['orbis-updates'];
        const apps = changes['app-updates'];
        const schedules = changes.schedules;
        if (orbis) {
          if (next.orbis && ['applying', 'accepted'].includes(next.orbis.state)) throw new ConflictException('Wait for the current Orbis update.');
          if (orbis.enabled && !next.settings.orbis.enabled) next.pauseReason = null;
          next.settings.orbis = orbis;
          next.orbis = null;
        }
        if (apps || schedules) {
          if (Object.values(next.apps).some((attempt) => ['applying', 'accepted'].includes(attempt.state)))
            throw new ConflictException('Wait for the current app update.');
          if (installed && this.appCapacityExceeded(next, installed)) throw new ConflictException('Too many retained apps.');
          if (schedules) next.settings.schedule.time = schedules.time;
          if (apps) next.settings.apps = { enabled: apps.enabled };
          const custom = new Map((schedules ?? before.schedules).apps.map((rule) => [rule.urn, rule.time]));
          for (const urn of Object.keys(next.rules)) if (!urn.endsWith(':_user')) delete next.rules[urn];
          for (const { urn, enabled } of (apps ?? before['app-updates']).rules) {
            const time = custom.get(urn);
            next.rules[urn] = enabled ? (time ? { mode: 'custom', time } : { mode: 'global' }) : { mode: 'disabled' };
          }
        }
        next.revision++;
        if (apps?.enabled) return 'clear-app-warning';
      },
      true,
      changes.schedules?.orbis,
    );
    return this.groupSettings(this.state);
  }

  private syncProjection(installed: string[], state = this.state) {
    return {
      'orbis-updates': structuredClone(state.settings.orbis),
      'app-updates': installed.map((urn) => ({ urn, enabled: this.appRule(urn, state).mode !== 'disabled' })),
      schedules: {
        time: state.settings.schedule.time,
        apps: installed.map((urn) => {
          const rule = this.appRule(urn, state);
          return rule?.mode === 'custom' ? { urn, mode: 'custom' as const, time: rule.time } : { urn, mode: 'global' as const };
        }),
      },
    };
  }

  private async syncInstalled() {
    const installed = (await this.apps.getApps())
      .map((app) => `${app.appName}:${app.appStoreSlug}`)
      .filter((urn) => /^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$/.test(urn) && !urn.endsWith(':_user'))
      .sort();
    if (installed.length > 256 || new Set(installed).size !== installed.length)
      throw new ConflictException('The installed app list needs review before settings sync.');
    return installed;
  }

  async clusterSnapshot() {
    await this.load();
    await this.writes;
    if (this.storageError) throw new ServiceUnavailableException('Automatic update settings are unavailable for sync.');
    return this.syncProjection(await this.syncInstalled());
  }

  async applyClusterSettings(values: Partial<Omit<SyncValues, 'customisation'>>, expected: Partial<Record<SyncCategory, string>>) {
    if (this.config.get('demoMode')) throw new BadRequestException('Settings sync is unavailable in demo mode.');
    const installed = await this.syncInstalled();
    const accepted = new Set(installed);
    const skipped = new Set<string>();
    let applied = this.syncProjection(installed);
    await this.change((next) => {
      const before = this.syncProjection(installed, next);
      for (const category of ['orbis-updates', 'app-updates', 'schedules'] as const)
        if (values[category] !== undefined && syncHash(before[category]) !== expected[category])
          throw new ConflictException('Update settings changed locally. Review current settings before syncing again.');
      if (values['orbis-updates'] && JSON.stringify(values['orbis-updates']) !== JSON.stringify(next.settings.orbis)) {
        if (next.orbis && ['applying', 'accepted'].includes(next.orbis.state))
          throw new ConflictException('Wait for the current Orbis update before syncing its policy.');
        const enabling = values['orbis-updates'].enabled && !next.settings.orbis.enabled;
        next.settings.orbis = structuredClone(values['orbis-updates']);
        if (enabling || (next.orbis && ['checking', 'planning', 'deferred'].includes(next.orbis.state))) next.orbis = null;
        if (enabling) next.pauseReason = null;
      }
      for (const policy of values['app-updates'] ?? []) {
        if (!accepted.has(policy.urn)) {
          skipped.add(policy.urn);
          continue;
        }
        const enabled = this.appRule(policy.urn, next).mode !== 'disabled';
        if (policy.enabled === enabled && next.rules[policy.urn] !== undefined) continue;
        if (next.apps[policy.urn] && ['applying', 'accepted'].includes(next.apps[policy.urn]?.state ?? ''))
          throw new ConflictException('Wait for the current app update before syncing its policy.');
        if (!policy.enabled) next.rules[policy.urn] = { mode: 'disabled' };
        else if (!next.rules[policy.urn] || next.rules[policy.urn]?.mode === 'disabled') next.rules[policy.urn] = { mode: 'global' };
        delete next.apps[policy.urn];
      }
      if (values.schedules) {
        next.settings.schedule.time = values.schedules.time;
        for (const schedule of values.schedules.apps) {
          if (!accepted.has(schedule.urn)) {
            skipped.add(schedule.urn);
            continue;
          }
          if (this.appRule(schedule.urn, next).mode !== 'disabled')
            next.rules[schedule.urn] = schedule.mode === 'custom' ? { mode: 'custom', time: schedule.time } : { mode: 'global' };
        }
      }
      next.revision++;
      applied = this.syncProjection(installed, next);
    });
    return { values: applied, skippedApps: skipped.size };
  }
  private systemReady() {
    return (
      !this.stopped &&
      !this.storageError &&
      !this.systemError &&
      this.system.enabled &&
      this.effectiveSystemSchedule() !== null &&
      this.system.policyRevision === this.system.revision &&
      this.system.settingsRevision === this.state.revision
    );
  }
  private async recordSystem(attempt: AutomaticUpdateAttempt, pause = false) {
    const identity = this.system.attempt?.at;
    await this.changeSystem((next) => {
      if (next.attempt?.at !== identity) return;
      next.attempt = attempt;
      if (pause && next.revision === next.policyRevision) {
        next.enabled = false;
        next.pauseReason = attempt.message;
        next.revision++;
      }
    });
  }
  private async dispatchSystem(phase: 'refresh' | 'install', slot: string, planId?: string) {
    if (!this.systemReady()) return;
    const attempt: AutomaticUpdateAttempt = {
      slot,
      state: 'applying',
      at: Date.now(),
      message: phase === 'refresh' ? 'Refreshing system package lists.' : 'Starting the scheduled system package update.',
    };
    await this.changeSystem((next) => {
      next.phase = phase;
      next.attempt = attempt;
    });
    if (!this.systemReady()) {
      await this.recordSystem({ ...attempt, state: 'complete', message: 'System update settings changed. No further operation was started.' });
      return;
    }
    try {
      const result = phase === 'refresh' ? await this.host.packageRefresh() : await this.host.packageApply(planId);
      if (typeof result.jobId !== 'string' || !/^[0-9a-f-]{36}$/i.test(result.jobId)) throw new Error('Invalid package job identity');
      if (phase === 'install' && result.jobId !== planId) throw new Error('Package job differs from the reviewed plan');
      await this.recordSystem({
        ...attempt,
        state: 'accepted',
        jobId: result.jobId,
        message: phase === 'refresh' ? 'The host is refreshing system package lists.' : 'The host accepted the scheduled system update.',
      });
    } catch (error) {
      // The host only answers this when it started nothing.
      const refused = error instanceof HttpException && error.getStatus() === 409;
      if (refused || phase === 'refresh') {
        const reason = refused ? spoken(error.message) : 'The host service did not confirm that it refreshes the package lists.';
        await this.recordSystem({
          ...attempt,
          state: refused ? 'failed' : 'interrupted',
          message: `Nothing was installed. ${reason} Orbis tries again tomorrow.`,
        });
        return;
      }
      await this.recordSystem(
        { ...attempt, state: 'interrupted', message: 'The system operation could not be confirmed. Review Updates before enabling it again.' },
        true,
      );
    }
  }
  private async appsStable() {
    return (await this.apps.getApps()).every((app) => stableApp.has(app.status));
  }
  private async systemIdle() {
    const status = await this.host.status();
    return isSettled(status) && (await this.appsStable()) && this.systemReady();
  }
  private async continueSystem() {
    const previous = this.system.attempt;
    if (!previous || previous.state !== 'accepted') return false;
    const settle = async (state: AutomaticUpdateAttempt['state'], message: string, pause = false) => {
      await this.recordSystem({ ...previous, state, message }, pause);
      return true;
    };
    if (!previous.jobId || !this.system.phase) return settle('interrupted', 'The system update job could not be verified. Review Updates.', true);
    const refreshing = this.system.phase === 'refresh';
    let job: Awaited<ReturnType<HostUpdatesService['packageJob']>>['job'];
    try {
      job = (await this.host.packageJob()).job;
      this.systemJobLostAt = null;
    } catch (error) {
      this.systemJobLostAt ??= Date.now();
      if (Date.now() - this.systemJobLostAt < SYSTEM_WAIT_MS) return true;
      this.systemJobLostAt = null;
      const reason = error instanceof HttpException ? ` ${spoken(error.message)}` : '';
      if (refreshing)
        return settle(
          'failed',
          `Nothing was installed. The refresh of the package lists could not be followed for an hour.${reason} Orbis tries again tomorrow.`,
        );
      return settle(
        'interrupted',
        `The scheduled system update could not be followed for an hour.${reason} Check Updates, then turn this on again.`,
        true,
      );
    }
    const own = job?.id === previous.jobId && (job.kind === 'refresh') === refreshing;
    if (!job || !own || !['queued', 'running', 'complete'].includes(job.state)) {
      const reason = own && job?.message ? ` ${spoken(job.message)}` : '';
      if (refreshing)
        return settle('failed', `Nothing was installed. The package lists could not be refreshed.${reason} Orbis tries again tomorrow.`);
      if (own && job?.untouched) return settle('failed', `Nothing was installed.${reason} Orbis tries again tomorrow.`);
      return settle('interrupted', `The scheduled system update did not finish.${reason} Check Updates, then turn this on again.`, true);
    }
    if (job.state !== 'complete') return true;
    if (!refreshing)
      return settle(
        'complete',
        job.rebootRequired
          ? 'System packages updated. Restart the server manually from Updates when ready.'
          : 'System packages updated successfully.',
      );
    if (!this.systemReady()) return settle('complete', 'Package lists refreshed. Changed settings stopped the automatic installation.');
    const wait = () =>
      Date.now() - previous.at < SYSTEM_WAIT_MS
        ? true
        : settle('deferred', 'Nothing was installed because Orbis or an app was busy for an hour. Orbis tries again tomorrow.');
    try {
      if (!(await this.systemIdle())) return wait();
      const inventory = await this.host.packages();
      if (!this.systemReady()) return true;
      if (!inventory.available) throw new ServiceUnavailableException(inventory.reason ?? 'The available updates could not be read.');
      if (
        inventory.fullUpgradeOnly ||
        inventory.truncated ||
        !Array.isArray(inventory.packages) ||
        inventory.packageCount !== inventory.packages.length ||
        inventory.packages.length > MAX_PACKAGES
      )
        throw new Error('Inventory requires manual review');
      const names = inventory.packages.filter((item) => item.ready !== false).map((item) => item.name);
      if (!names.length) return settle('no-update', 'System package lists refreshed. No updates are available.');
      if (
        new Set(names).size !== names.length ||
        inventory.packages.some(
          (item) => !Array.isArray(item.sources) || !item.sources.length || !item.sources.every((source) => source.trusted === true),
        )
      )
        throw new Error('Unverified package source');
      const plan = await this.host.packagePlan(names);
      if (!this.systemReady()) return true;
      if (
        !Array.isArray(plan.selected) ||
        !Array.isArray(plan.operations) ||
        !plan.operations.length ||
        plan.operations.length > MAX_PACKAGES ||
        plan.selected.length !== names.length ||
        new Set(plan.selected.map((item) => item.name)).size !== names.length ||
        plan.operations.some((item) => !['install', 'upgrade'].includes(item.action)) ||
        plan.selected.some(
          (item) =>
            !inventory.packages?.some(
              (candidate) =>
                candidate.name === item.name &&
                candidate.candidateVersion === item.candidateVersion &&
                candidate.installedVersion === item.installedVersion,
            ),
        )
      )
        throw new Error('Package plan changed');
      if (!(await this.systemIdle())) return wait();
      await this.dispatchSystem('install', previous.slot, plan.planId);
    } catch (error) {
      if (error instanceof HttpException) return settle('failed', `Nothing was installed. ${spoken(error.message)} Orbis tries again tomorrow.`);
      return settle('failed', 'Automatic system updates are paused. Review package changes in Updates.', true);
    }
    return true;
  }
  tick() {
    if (backupDiskActive() && !this.pending) return Promise.resolve();
    if (!this.pending) {
      const release = enterBackupMutation();
      if (!release) return Promise.resolve();
      this.pending = this.run()
        .catch(() => this.logger.warn('An automatic update check failed. No operation will be replayed.'))
        .finally(() => {
          this.pending = undefined;
          release();
        });
    }
    return this.pending;
  }
  private quiet(revision: number) {
    return (
      !this.stopped &&
      !backupDiskActive() &&
      !this.storageError &&
      this.state.revision === revision &&
      this.state.settings.orbis.enabled &&
      Date.now() - this.startedAt >= QUIET_MS &&
      this.activity.isIdleFor(QUIET_MS)
    );
  }
  private async recordCore(attempt: AutomaticUpdateAttempt, pause = false, revision?: number) {
    await this.change((next) => {
      if (revision !== undefined && next.revision !== revision) return;
      next.orbis = attempt;
      if (pause) {
        next.settings.orbis.enabled = false;
        next.pauseReason = attempt.message;
        next.revision++;
      }
    });
  }
  private async runCore(slot: string, revision: number) {
    let stage: AutomaticUpdateAttempt['state'] = 'checking';
    let targetTag = this.state.orbis?.slot === slot && this.state.orbis.state === 'deferred' ? this.state.orbis.targetTag : undefined;
    const record = (state: AutomaticUpdateAttempt['state'], message: string, options: { jobId?: string; backupId?: string; pause?: boolean } = {}) =>
      this.recordCore(
        {
          slot,
          state,
          ...(targetTag ? { targetTag } : {}),
          at: Date.now(),
          ...(options.jobId ? { jobId: options.jobId } : {}),
          ...(options.backupId ? { backupId: options.backupId } : {}),
          message,
        },
        options.pause,
        revision,
      );
    try {
      const channel = (await this.channels.read()).channel;
      const installed = valid(process.env.ORBIS_VERSION);
      const isUpgrade = (tag: string) => installed !== null && releaseAllowedOnChannel(tag, channel) && gt(tag, installed);
      // A manual install can overtake a deferred target between checks.
      if (targetTag && !isUpgrade(targetTag)) targetTag = undefined;
      if (!targetTag) {
        await record('checking', 'Checking for a newer Orbis release.');
        const latest = await this.releases.latest(channel);
        if (!latest?.imageManifestUrl || !isUpgrade(latest.tag)) return await record('no-update', 'Orbis is up to date.');
        targetTag = latest.tag;
      }
      if (!this.quiet(revision)) return await record('deferred', 'A browser became active. The update will wait.');
      stage = 'planning';
      await record(stage, 'Preparing the Orbis update.');
      const plan = await this.host.plan(targetTag);
      if (plan.appsMustBeStopped !== false)
        return await record('deferred', 'This release requires stopped applications. Review it manually in Updates.', { pause: true });
      const status = await this.host.status();
      const appsStable = await this.appsStable();
      if (!this.quiet(revision) || !isSettled(status) || !appsStable || plan.currentTag !== process.env.ORBIS_VERSION || plan.targetTag !== targetTag)
        return await record('deferred', 'Waiting until Orbis is idle and other operations have finished.');
      stage = 'applying';
      await record(stage, 'Starting the Orbis update.', { jobId: plan.planId });
      if (!this.quiet(revision)) return await record('deferred', 'A browser became active. The update will wait.');
      const { jobId, backupId } = await this.host.apply(plan.planId);
      await record('accepted', backupId ? 'Backing up apps and settings in Memory Lane.' : 'The host accepted the Orbis update.', {
        jobId,
        backupId,
      });
    } catch (error) {
      if (error instanceof UpdateBackupFailed) return await record('failed', skippedBackup(error.message));
      const checking = stage === 'checking';
      await record(
        'failed',
        checking
          ? 'The release check failed. A new check will wait until the next day.'
          : 'The automatic Orbis update needs review in Updates before it can run again.',
        { pause: !checking },
      );
    }
  }
  private async run() {
    await this.load();
    if (this.stopped || this.storageError || this.config.get('demoMode') || Date.now() - this.startedAt < QUIET_MS) return;
    await this.followBackup();
    if (await this.continueSystem()) return;
    const installed = this.state.settings.apps?.enabled || Object.keys(this.state.apps).length ? await this.storeAppUrns() : new Set<string>();
    await this.reconcileAppCapacity(installed);
    const state = this.state;
    const schedule = this.effectiveSchedule();
    const now = Date.now();
    const slot = dailyUpdateSlot(this.effectiveCoreSchedule(), now, state.settings.orbis.mode === 'idle');
    const systemSchedule = this.effectiveSystemSchedule();
    const systemSlot = systemSchedule ? dailyUpdateSlot(systemSchedule, now) : null;
    const systemRevision = this.system.revision;
    const dueSystem = !this.systemError && this.system.enabled && systemSlot?.due && this.system.attempt?.slot !== systemSlot.key;
    const dueCore =
      state.settings.orbis.enabled && slot.due && (state.orbis?.slot !== slot.key || state.orbis.state === 'deferred') && this.quiet(state.revision);
    const appRules = { ...state.rules };
    if (state.settings.apps?.enabled) {
      for (const urn of installed) appRules[urn] ??= { mode: 'global' };
    }
    const dueApps = Object.entries(appRules).flatMap(([urn, rule]) => {
      if (rule.mode === 'disabled') return [];
      const selected = dailyUpdateSlot({ ...schedule, time: rule.mode === 'custom' ? (rule.time ?? schedule.time) : schedule.time }, now);
      return selected.due && state.apps[urn]?.slot !== selected.key ? [{ urn, slot: selected.key }] : [];
    });
    if (!dueCore && !dueSystem && !dueApps.length) return;
    const status = await this.host.status();
    if (this.state.revision !== state.revision || this.stopped) return;
    if (dueCore && isSettled(status) && (status.job?.state !== 'failed' || backupStopped(status.job)) && (await this.appsStable())) {
      await this.runCore(slot.key, state.revision);
      return;
    }
    if (dueSystem && isSettled(status) && !this.systemUnsupported(status) && (await this.appsStable())) {
      if (this.system.revision !== systemRevision || this.state.revision !== state.revision) return;
      await this.changeSystem((next) => {
        next.policyRevision = systemRevision;
        next.settingsRevision = state.revision;
      });
      if (this.systemReady() && systemSlot) await this.dispatchSystem('refresh', systemSlot.key);
      return;
    }
    if ((status.available && (status.coreState !== 'running' || busyHost.has(status.job?.state ?? ''))) || this.state.revision !== state.revision)
      return;
    if (!(await this.appsStable())) return;
    for (const { urn, slot } of dueApps) {
      if (this.stopped || this.state.revision !== state.revision) return;
      const checked = (result: 'failed' | 'no-update', message: string) =>
        this.recordAppAttempt(urn, state.revision, (previous) =>
          previous?.targetVersion !== undefined ? { ...previous, slot } : { slot, state: result, at: Date.now(), message },
        );
      const appUrn = this.appUrn(urn);
      const app = await this.apps.getAppByUrn(appUrn);
      if (!app || !normalApp.has(app.status) || urn.endsWith(':_user')) continue;
      if (!state.apps[urn] && Object.keys(state.apps).length >= automaticAppLimit) {
        await this.recordAppAttempt(urn, state.revision, () => undefined);
        continue;
      }
      const update = await this.marketplace.getAppUpdateInfo(appUrn).catch(() => null);
      if (!update) {
        if (!(await checked('failed', 'The app update check failed. A new check will wait until the next day.'))) return;
        continue;
      }
      if (!Number.isSafeInteger(update.latestVersion) || update.latestVersion <= app.version || app.ignoredVersion === update.latestVersion) {
        if (!(await checked('no-update', 'No eligible app update.'))) return;
        continue;
      }
      if (state.apps[urn]?.targetVersion === update.latestVersion) {
        if (!(await this.recordAppAttempt(urn, state.revision, (previous) => (previous ? { ...previous, slot } : undefined)))) return;
        continue;
      }
      const attempt: AutomaticUpdateAttempt = {
        slot,
        state: 'applying',
        targetVersion: update.latestVersion,
        at: Date.now(),
        message: 'Starting the scheduled app update with a backup.',
      };
      if (!(await this.recordAppAttempt(urn, state.revision, () => attempt))) return;
      if (this.state.revision !== state.revision || this.stopped) return;
      try {
        const result = await this.lifecycle.updateApp({ appUrn, performBackup: true });
        await this.change((next) => {
          next.apps[urn] = { ...attempt, state: 'accepted', jobId: result.requestId, message: 'The app update was queued with a backup.' };
        });
      } catch (error) {
        if (error instanceof AppAccessRequired) {
          await this.change((next) => {
            next.apps[urn] = { slot, state: 'deferred', at: Date.now(), message: error.message };
          });
          continue;
        }
        await this.change((next) => {
          // A backup of the server only delays the update.
          if (error instanceof AppHeldException) {
            const previous = state.apps[urn];
            if (previous) next.apps[urn] = previous;
            else delete next.apps[urn];
            return;
          }
          next.apps[urn] = { ...attempt, state: 'failed', message: 'This app update failed. Its version will not be retried automatically.' };
        });
      }
      return;
    }
  }
}
