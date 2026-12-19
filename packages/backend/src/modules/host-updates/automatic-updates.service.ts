import { coreCaptureRecoveryRequired } from '@/common/backup-maintenance';
import fs, { constants, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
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
import { installationMode } from '@/common/installation-mode';
import { enterBackupMutation } from '@/common/backup-maintenance';
import { backupDiskActive } from '@/common/backup-disk';
import { assertBackupMaintenanceLease, type BackupMaintenanceLease } from '@/common/backup-maintenance-lease';
import { assertResetExportAccess, type ResetExportPlan, type SettingsExportAccess } from '../system-backups/settings-export-authorization';
import { castAppUrn } from '@/common/helpers/app-helpers';
import { AppsRepository } from '../apps/apps.repository';
import { MarketplaceService } from '../marketplace/marketplace.service';
import { AppLifecycleService } from '../app-lifecycle/app-lifecycle.service';
import { OrbisReleaseService } from '../system/orbis-release.service';
import { OrbisReleaseChannelsService } from '../system/orbis-release-channels.service';
import { HostUpdatesService, type HostUpdateStatus } from './host-updates.service';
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

const QUIET_MS = 10 * 60_000;
const normalApp = new Set(['running', 'stopped']);
const stableApp = new Set(['running', 'stopped', 'missing']);
const busyHost = new Set(['queued', 'running', 'recovering', 'interrupted']);
const appCapacityReason = 'Automatic app update tracking reached the 256-app limit. Review installed apps and retained update history.';
const appWarningRecord = { version: 1 as const, reason: 'capacity' as const };
type AppWarningChange = 'capacity-warning' | 'clear-app-warning';
type AppStateMutation = ((next: AutomaticUpdateState) => void) | ((next: AutomaticUpdateState) => AppWarningChange | undefined);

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
    const validTimezone = (value: unknown): value is string => {
      if (typeof value !== 'string' || !value || value.length > 100) return false;
      try {
        new Intl.DateTimeFormat('en', { timeZone: value }).format();
        return true;
      } catch {
        return false;
      }
    };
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
  private effectiveSchedule() {
    return { time: this.state.settings.schedule.time, timezone: this.serverTimezone() };
  }
  private effectiveCoreSchedule() {
    return { time: this.schedulePolicy?.orbis.time ?? this.state.settings.schedule.time, timezone: this.serverTimezone() };
  }
  private effectiveSystemSchedule() {
    return this.schedulePolicy?.system.time ? { time: this.schedulePolicy.system.time, timezone: this.serverTimezone() } : null;
  }
  private serverTime(timezone: string) {
    return { now: Date.now(), timezone };
  }

  async onModuleInit() {
    if (coreCaptureRecoveryRequired()) return;
    await this.load();
    this.ensureTimer();
  }
  onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }
  private file() {
    return path.join(this.config.get('directories').dataDir, 'state', 'automatic-updates', 'settings.json');
  }
  private systemFile() {
    return path.join(path.dirname(this.file()), 'system.json');
  }
  private scheduleFile() {
    return path.join(path.dirname(this.file()), 'schedule-policy.json');
  }
  private appWarningFile() {
    return path.join(path.dirname(this.file()), 'app-capacity-warning.json');
  }
  private async appWarningRecord() {
    const directory = await fs.lstat(path.dirname(this.appWarningFile())).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!directory) return null;
    if (
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      (directory.mode & 0o077) !== 0 ||
      (process.getuid && directory.uid !== process.getuid())
    )
      throw new Error('Unsafe app warning directory');
    let handle: FileHandle;
    try {
      handle = await fs.open(this.appWarningFile(), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      const before = await handle.stat();
      if (
        !before.isFile() ||
        before.nlink !== 1 ||
        (before.mode & 0o077) !== 0 ||
        before.size > 128 ||
        (process.getuid && before.uid !== process.getuid())
      )
        throw new Error('Unsafe app warning file');
      const buffer = Buffer.alloc(129);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const after = await handle.stat();
      if (
        bytesRead > 128 ||
        bytesRead !== before.size ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        buffer.subarray(0, bytesRead).toString('utf8').trim() !== JSON.stringify(appWarningRecord)
      )
        throw new Error('Invalid app warning record');
      return before;
    } finally {
      await handle.close();
    }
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
    const current = await fs.lstat(this.appWarningFile());
    if (
      previous.dev !== current.dev ||
      previous.ino !== current.ino ||
      previous.size !== current.size ||
      previous.mtimeMs !== current.mtimeMs ||
      previous.ctimeMs !== current.ctimeMs
    )
      throw new Error('App warning changed');
    await fs.unlink(this.appWarningFile());
    const directory = await fs.open(path.dirname(this.appWarningFile()), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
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
  private async readStored() {
    try {
      const stat = await fs.lstat(this.file());
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > 256 * 1024 ||
        (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid())
      )
        throw new Error('Unsafe automatic update settings');
      const parsed = automaticUpdateStateSchema(JSON.parse(await fs.readFile(this.file(), 'utf8')));
      if (parsed instanceof type.errors) throw new Error('Invalid automatic update settings');
      this.state = parsed;
      this.storedStateExists = true;
      const previous = this.state.orbis;
      const interrupted = previous && ['checking', 'planning', 'applying', 'accepted'].includes(previous.state);
      if (interrupted) {
        const done = previous?.targetTag === process.env.ORBIS_VERSION && ['applying', 'accepted'].includes(previous.state);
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
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.storageError = 'Automatic update settings could not be read safely. Automatic updates are disabled.';
      this.state.settings.orbis.enabled = false;
      this.state.rules = {};
      this.logger.warn(this.storageError);
    }
  }

  private async readSystemStored() {
    try {
      const stat = await fs.lstat(this.systemFile());
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > 16 * 1024 ||
        (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid())
      )
        throw new Error('Unsafe system update settings');
      const parsed = systemUpdateStateSchema(JSON.parse(await fs.readFile(this.systemFile(), 'utf8')));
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
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.systemError = 'System update settings could not be read safely. Automatic system updates are disabled.';
      this.system.enabled = false;
      this.logger.warn(this.systemError);
    }
  }

  private async persist(next: AutomaticUpdateState | SystemUpdateState | typeof appWarningRecord | AutomaticSchedulePolicy, file = this.file()) {
    const directory = path.dirname(file);
    const temporary = `${file}.${randomUUID()}.tmp`;
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const parent = await fs.lstat(directory);
    if (!parent.isDirectory() || parent.isSymbolicLink() || (parent.mode & 0o077) !== 0 || (process.getuid && parent.uid !== process.getuid()))
      throw new Error('Unsafe automatic update directory');
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(next)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, file);
      const handleDirectory = await fs.open(directory, 'r');
      try {
        await handleDirectory.sync();
      } finally {
        await handleDirectory.close();
      }
    } finally {
      await fs.rm(temporary, { force: true });
    }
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
  /** Internal snapshot only: historical attempts are evidence, never instructions to resume. */
  async snapshotForReset(options: { plan: ResetExportPlan; access: SettingsExportAccess; lease: BackupMaintenanceLease; signal: AbortSignal }) {
    const plan = structuredClone(options.plan);
    const guard = async () => {
      options.signal.throwIfAborted();
      assertBackupMaintenanceLease(options.lease);
      await assertResetExportAccess(options.access, plan);
      options.signal.throwIfAborted();
      assertBackupMaintenanceLease(options.lease);
    };
    await guard();
    await this.load();
    const writes = this.writes;
    await writes;
    await guard();
    const fail = () => new ConflictException('Automatic update state needs review before a reset safety backup.');
    if (!this.policyLoaded || this.storageError || this.systemError || this.pending || this.writes !== writes) throw fail();
    const value = structuredClone({ state: this.state, system: this.system, policy: this.schedulePolicy });
    automaticUpdateStateSchema.assert(value.state);
    systemUpdateStateSchema.assert(value.system);
    if (await readAutomaticSchedulePending(`${this.scheduleFile()}.pending`)) throw fail();
    const policy = await readAutomaticSchedulePolicy(this.scheduleFile());
    if (JSON.stringify(policy) !== JSON.stringify(value.policy)) throw fail();
    if (
      policy &&
      (policy.orbis.revision !== value.state.revision ||
        policy.system.revision !== value.system.revision ||
        policy.orbis.enabled !== value.state.settings.orbis.enabled ||
        policy.system.enabled !== value.system.enabled)
    )
      throw fail();
    await guard();
    if (this.writes !== writes || JSON.stringify(value) !== JSON.stringify({ state: this.state, system: this.system, policy: this.schedulePolicy }))
      throw fail();
    const freeze = <T>(entry: T): T => {
      if (entry && typeof entry === 'object') {
        for (const child of Object.values(entry)) freeze(child);
        Object.freeze(entry);
      }
      return entry;
    };
    return freeze(value);
  }
  async update(raw: unknown) {
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
    const { orbisSchedule, expectedRevision, ...legacy } = body ?? {};
    if (orbisSchedule !== undefined && !automaticScheduleRequestSchema.allows(orbisSchedule))
      throw new BadRequestException('Choose a valid Orbis update time.');
    if (expectedRevision !== undefined && !automaticScheduleRevisionSchema.allows(expectedRevision))
      throw new BadRequestException('Refresh update settings before saving.');
    const schedule = body?.schedule;
    const settings = parseAutomaticSettings(
      schedule && typeof schedule === 'object' && !Array.isArray(schedule)
        ? { ...legacy, schedule: { ...schedule, timezone: this.serverTimezone() } }
        : raw,
    );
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
      next.enabled = false;
      next.attempt = null;
      next.phase = null;
      next.settingsRevision = null;
      next.policyRevision = null;
      next.pauseReason = null;
      next.revision++;
    });
  }
  async pauseForDowngrade() {
    await this.change((next) => {
      next.settings.orbis.enabled = false;
      next.pauseReason = 'Automatic Orbis updates were paused for a downgrade. Enable them again when you are ready.';
      next.revision++;
    });
    if (!this.systemError && (this.system.enabled || this.system.attempt?.state === 'accepted')) {
      await this.changeSystem((next) => {
        next.enabled = false;
        next.pauseReason = 'Automatic system updates were paused for a downgrade. Enable them again when you are ready.';
        next.revision++;
      });
    }
  }

  async readSystem() {
    await this.load();
    const reason = this.systemError ?? this.storageError;
    const shared = this.effectiveSchedule();
    return {
      settings: { enabled: this.system.enabled, schedule: this.effectiveSystemSchedule() },
      revision: this.system.revision,
      capabilities: ['independent-schedules.v1'],
      shared,
      serverTime: this.serverTime(shared.timezone),
      available: !reason,
      ...(reason ? { reason } : {}),
      pauseReason: this.system.pauseReason,
      lastAttempt: this.system.attempt,
    };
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
      const status = await this.host.status();
      if (status.capabilities?.includes('packages.external.v1'))
        throw new BadRequestException('Schedule operating system updates with the host package manager.');
      if (!status.capabilities?.includes('packages.refresh.v1'))
        throw new BadRequestException('Update the Orbis host service to enable automatic system updates.');
      if (!this.healthy(status)) throw new BadRequestException('Automatic system updates require a healthy enrolled Orbis server.');
      const inventory = await this.host.packages();
      if (!inventory.available || inventory.manager !== 'apt')
        throw new BadRequestException(inventory.reason ?? 'Automatic system updates require a supported APT host.');
    }
    await this.changeSystem(
      (next) => {
        if (next.revision !== revision || (settings.enabled && this.state.revision !== settingsRevision))
          throw new BadRequestException('System update settings changed. Reload them before saving again.');
        if (settings.enabled) {
          next.pauseReason = null;
          if (!next.attempt || !['accepted', 'applying', 'planning', 'checking'].includes(next.attempt.state)) {
            next.attempt = null;
            next.phase = null;
            next.settingsRevision = null;
            next.policyRevision = null;
          }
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
        (attempt.state === 'no-update' || attempt.state === 'failed')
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
      this.system.settingsRevision === this.state.revision &&
      installationMode().phase === 'normal'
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
    } catch {
      await this.recordSystem(
        { ...attempt, state: 'interrupted', message: 'The system operation could not be confirmed. Review Updates before enabling it again.' },
        true,
      );
    }
  }
  private async continueSystem() {
    const previous = this.system.attempt;
    if (!previous || previous.state !== 'accepted') return false;
    if (!previous.jobId || !this.system.phase) {
      await this.recordSystem({ ...previous, state: 'interrupted', message: 'The system update job could not be verified. Review Updates.' }, true);
      return true;
    }
    let job: Awaited<ReturnType<HostUpdatesService['packageJob']>>['job'];
    try {
      job = (await this.host.packageJob()).job;
    } catch {
      return true;
    }
    if (!job || job.id !== previous.jobId || !['queued', 'running', 'complete'].includes(job.state)) {
      await this.recordSystem({ ...previous, state: 'interrupted', message: 'The scheduled system job needs review in Updates.' }, true);
      return true;
    }
    if ((job.kind === 'refresh') !== (this.system.phase === 'refresh')) {
      await this.recordSystem({ ...previous, state: 'interrupted', message: 'The scheduled system job type changed. Review Updates.' }, true);
      return true;
    }
    if (job.state !== 'complete') return true;
    if (this.system.phase === 'install') {
      await this.recordSystem({
        ...previous,
        state: 'complete',
        message: job.rebootRequired
          ? 'System packages updated. Restart the server manually from Updates when ready.'
          : 'System packages updated successfully.',
      });
      return true;
    }
    if (!this.systemReady()) {
      await this.recordSystem({
        ...previous,
        state: 'complete',
        message: 'Package lists refreshed. Changed settings stopped the automatic installation.',
      });
      return true;
    }
    try {
      const status = await this.host.status();
      if (!this.systemReady()) return true;
      if (!this.healthy(status)) throw new Error('Host not ready');
      const applications = await this.apps.getApps();
      if (!this.systemReady() || applications.some((app) => !stableApp.has(app.status))) return true;
      const inventory = await this.host.packages();
      if (!this.systemReady()) return true;
      if (
        !inventory.available ||
        inventory.manager !== 'apt' ||
        inventory.truncated ||
        !Array.isArray(inventory.packages) ||
        inventory.packageCount !== inventory.packages.length ||
        inventory.packages.length > 250
      )
        throw new Error('Inventory requires manual review');
      if (!inventory.packages.length) {
        await this.recordSystem({ ...previous, state: 'no-update', message: 'System package lists refreshed. No updates are available.' });
        return true;
      }
      const names = inventory.packages.map((item) => item.name);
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
        plan.operations.length > 250 ||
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
      const current = await this.host.status();
      if (!this.systemReady()) return true;
      if (!this.healthy(current)) throw new Error('Host not ready');
      const currentApps = await this.apps.getApps();
      if (!this.systemReady() || currentApps.some((app) => !stableApp.has(app.status))) return true;
      await this.dispatchSystem('install', previous.slot, plan.planId);
    } catch {
      await this.recordSystem(
        { ...previous, state: 'failed', message: 'Automatic system updates are paused. Review package changes in Updates.' },
        true,
      );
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
  private healthy(status: HostUpdateStatus) {
    return (
      status.available &&
      status.enrolled &&
      status.imageMatches &&
      status.coreState === 'running' &&
      status.coreHealth === 'healthy' &&
      status.currentTag === process.env.ORBIS_VERSION &&
      !busyHost.has(status.job?.state ?? '') &&
      status.job?.state !== 'failed'
    );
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
    const record = (attempt: AutomaticUpdateAttempt, pause = false) => this.recordCore(attempt, pause, revision);
    let stage: AutomaticUpdateAttempt['state'] = 'checking';
    let targetTag = this.state.orbis?.slot === slot && this.state.orbis.state === 'deferred' ? this.state.orbis.targetTag : undefined;
    try {
      const channel = (await this.channels.read()).channel;
      const installed = valid(process.env.ORBIS_VERSION);
      const isUpgrade = (tag: string) => installed !== null && releaseAllowedOnChannel(tag, channel) && gt(tag, installed);
      // A manual install can overtake a deferred target between checks.
      if (targetTag && !isUpgrade(targetTag)) targetTag = undefined;
      if (!targetTag) {
        await record({ slot, state: 'checking', at: Date.now(), message: 'Checking for a newer Orbis release.' });
        const latest = await this.releases.latest(channel);
        if (!latest?.imageManifestUrl || !isUpgrade(latest.tag)) {
          await record({ slot, state: 'no-update', at: Date.now(), message: 'Orbis is up to date.' });
          return;
        }
        if (latest.installerRequired) {
          await record({ slot, state: 'deferred', at: Date.now(), message: 'Run the Orbis CLI installer on this server to upgrade.' }, true);
          return;
        }
        targetTag = latest.tag;
      }
      if (!this.quiet(revision)) {
        await record({ slot, state: 'deferred', targetTag, at: Date.now(), message: 'A browser became active. The update will wait.' });
        return;
      }
      stage = 'planning';
      await record({ slot, state: stage, targetTag, at: Date.now(), message: 'Preparing the Orbis update.' });
      const plan = await this.host.plan(targetTag);
      if (plan.appsMustBeStopped !== false) {
        await record(
          {
            slot,
            state: 'deferred',
            targetTag,
            at: Date.now(),
            message: 'This release requires stopped applications. Review it manually in Updates.',
          },
          true,
        );
        return;
      }
      const status = await this.host.status();
      const applications = await this.apps.getApps();
      if (
        !this.quiet(revision) ||
        !this.healthy(status) ||
        applications.some((app) => !stableApp.has(app.status)) ||
        plan.currentTag !== process.env.ORBIS_VERSION ||
        plan.targetTag !== targetTag
      ) {
        await record({
          slot,
          state: 'deferred',
          targetTag,
          at: Date.now(),
          message: 'Waiting until Orbis is idle and other operations have finished.',
        });
        return;
      }
      stage = 'applying';
      await record({ slot, state: stage, targetTag, at: Date.now(), message: 'Starting the Orbis update.' });
      if (!this.quiet(revision)) {
        await record({ slot, state: 'deferred', targetTag, at: Date.now(), message: 'A browser became active. The update will wait.' });
        return;
      }
      const result = await this.host.apply(plan.planId);
      await record({
        slot,
        state: 'accepted',
        targetTag,
        at: Date.now(),
        jobId: result.jobId,
        message: 'The host accepted the Orbis update.',
      });
    } catch {
      await record(
        {
          slot,
          state: 'failed',
          ...(targetTag ? { targetTag } : {}),
          at: Date.now(),
          message:
            stage === 'checking'
              ? 'The release check failed. A new check will wait until the next day.'
              : 'The automatic Orbis update needs review in Updates before it can run again.',
        },
        stage !== 'checking',
      );
    }
  }
  private async run() {
    await this.load();
    if (
      this.stopped ||
      this.storageError ||
      this.config.get('demoMode') ||
      installationMode().phase !== 'normal' ||
      Date.now() - this.startedAt < QUIET_MS
    )
      return;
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
    const dueSystem =
      !this.systemError && this.system.enabled && systemSlot !== null && systemSlot.due && this.system.attempt?.slot !== systemSlot.key;
    const dueCore =
      state.settings.orbis.enabled && slot.due && (state.orbis?.slot !== slot.key || state.orbis.state === 'deferred') && this.quiet(state.revision);
    const appRules = { ...state.rules };
    if (state.settings.apps?.enabled) {
      for (const urn of installed) appRules[urn] ??= { mode: 'global' };
    }
    const dueApps = Object.entries(appRules).filter(
      ([urn, rule]) =>
        rule.mode !== 'disabled' &&
        (() => {
          const selected = dailyUpdateSlot({ ...schedule, time: rule.mode === 'custom' ? (rule.time ?? schedule.time) : schedule.time }, now);
          return selected.due && state.apps[urn]?.slot !== selected.key;
        })(),
    );
    if (!dueCore && !dueSystem && !dueApps.length) return;
    const status = await this.host.status();
    if (this.state.revision !== state.revision || this.stopped) return;
    if (dueCore && this.healthy(status) && (await this.apps.getApps()).every((app) => stableApp.has(app.status))) {
      await this.runCore(slot.key, state.revision);
      return;
    }
    if (
      dueSystem &&
      this.healthy(status) &&
      status.capabilities?.includes('packages.refresh.v1') &&
      (await this.apps.getApps()).every((app) => stableApp.has(app.status))
    ) {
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
    if ((await this.apps.getApps()).some((app) => !stableApp.has(app.status))) return;
    for (const [urn, rule] of dueApps) {
      if (this.stopped || this.state.revision !== state.revision || installationMode().phase !== 'normal') return;
      const selected = dailyUpdateSlot({ ...schedule, time: rule.mode === 'custom' ? (rule.time ?? schedule.time) : schedule.time }, now);
      const appUrn = this.appUrn(urn);
      const app = await this.apps.getAppByUrn(appUrn);
      if (!app || !normalApp.has(app.status) || urn.endsWith(':_user')) continue;
      if (!state.apps[urn] && Object.keys(state.apps).length >= automaticAppLimit) {
        await this.recordAppAttempt(urn, state.revision, () => undefined);
        continue;
      }
      const update = await this.marketplace.getAppUpdateInfo(appUrn).catch(() => null);
      if (!update) {
        if (
          !(await this.recordAppAttempt(urn, state.revision, (previous) =>
            previous?.targetVersion !== undefined
              ? { ...previous, slot: selected.key }
              : {
                  slot: selected.key,
                  state: 'failed',
                  at: Date.now(),
                  message: 'The app update check failed. A new check will wait until the next day.',
                },
          ))
        )
          return;
        continue;
      }
      if (!Number.isSafeInteger(update.latestVersion) || update.latestVersion <= app.version || app.ignoredVersion === update.latestVersion) {
        if (
          !(await this.recordAppAttempt(urn, state.revision, (previous) =>
            previous?.targetVersion !== undefined
              ? { ...previous, slot: selected.key }
              : { slot: selected.key, state: 'no-update', at: Date.now(), message: 'No eligible app update.' },
          ))
        )
          return;
        continue;
      }
      if (state.apps[urn]?.targetVersion === update.latestVersion) {
        if (!(await this.recordAppAttempt(urn, state.revision, (previous) => (previous ? { ...previous, slot: selected.key } : undefined)))) return;
        continue;
      }
      const attempt: AutomaticUpdateAttempt = {
        slot: selected.key,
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
      } catch {
        await this.change((next) => {
          next.apps[urn] = { ...attempt, state: 'failed', message: 'This app update failed. Its version will not be retried automatically.' };
        });
      }
      return;
    }
  }
}
