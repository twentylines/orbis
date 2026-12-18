import { AppLifecycleService } from '../app-lifecycle/app-lifecycle.service';
import { requireRecovery } from './recovery-session';
import { credentialWriters } from '../sentinel-recovery/writer-gate';
import { coreCaptureRecoveryRequired, setResetStep } from '@/common/backup-maintenance';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import os from 'node:os';
import { BadRequestException, ConflictException, Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { Request } from 'express';
import { eq, inArray, sql } from 'drizzle-orm';
import { DATABASE, type Database } from '@/core/database/database.module';
import { link, orbisResetReceipt, user } from '@/core/database/drizzle/schema';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AuthService } from '../auth/auth.service';
import { PasskeyService } from '../auth/passkey.service';
import { PasskeyStore } from '../auth/passkey.store';
import { SessionManager } from '../auth/session.manager';
import { ClusterStateService } from '../cluster/cluster-state.service';
import { ClusterSyncStore } from '../cluster/cluster-sync.store';
import { AutomaticUpdatesService } from '../host-updates/automatic-updates.service';
import {
  acquireBackupMaintenance,
  enterResetOwnershipReconciliation,
  BackupDrainBusyError,
  backupMaintenanceActive,
  backupMaintenanceOutsideResetActive,
  setResetRecoveryRequired,
  setResetOperationActive,
} from '@/common/backup-maintenance';
import { notifyClientStatusChanged, notifyResetStarted, readOperationStatus } from '@/common/restoration-status';
import { defaultTimeMachinePreferences } from '@runtipi/common/schemas/time-machine';
import { TimeMachineService } from '../system-backups/time-machine.service';
import { SystemBackupsService } from '../system-backups/system-backups.service';
import { SettingsBackupsService } from '../system-backups/settings-backups.service';
import { ResetState, type ResetAccounts, type ResetJournal } from './reset-state';
import { resetSensitiveActionBinding } from './reset-contract';
import type { LegacyResetJournal } from './reset-contract';
import { CredentialSynchronization } from '../sentinel-recovery/credential-synchronization.service';
import type { OwnershipWriteLease } from '../sentinel-recovery/ownership-authority';

const invalid = () => new BadRequestException('Choose a reset option and enter its confirmation phrase.');
export function resetChoice(value: unknown): ResetAccounts {
  if (value !== 'keep' && value !== 'remove') throw invalid();
  return value;
}
export function resetBinding(accounts: ResetAccounts, eraseApps = false) {
  if (!eraseApps) return resetSensitiveActionBinding(resetChoice(accounts));
  if (accounts !== 'remove') throw invalid();
  return createHash('sha256').update('orbis-reset-v1\nremove\nerase-managed-apps-and-data').digest('hex');
}

function resetScope(value: Record<string, unknown>) {
  const accounts = resetChoice(value.accounts);
  if ('eraseApps' in value && (value.eraseApps !== true || accounts !== 'remove')) throw invalid();
  return { accounts, eraseApps: value.eraseApps === true };
}

// A completed journal keeps the existing Host format. No app targets are replayed on startup.
function completedJournal({ eraseApps: _targets, ...journal }: LegacyResetJournal): LegacyResetJournal {
  return { ...journal, phase: 'complete' };
}
const sameActor = (a: Awaited<ReturnType<AuthService['operatorActionContext']>>, b: Awaited<ReturnType<AuthService['operatorActionContext']>>) =>
  a.userId === b.userId && a.sessionBinding === b.sessionBinding && a.securityBinding === b.securityBinding;

@Injectable()
export class ResetService {
  private busy = false;
  private readonly store: ResetState;
  constructor(
    private readonly config: ConfigurationService,
    @Inject(DATABASE) private readonly db: Database,
    private readonly auth: AuthService,
    private readonly passkeys: PasskeyService,
    private readonly keys: PasskeyStore,
    private readonly sessions: SessionManager,
    private readonly cluster: ClusterStateService,
    private readonly sync: ClusterSyncStore,
    private readonly automatic: AutomaticUpdatesService,
    private readonly machine: TimeMachineService,
    private readonly backups: SystemBackupsService,
    private readonly bundles: SettingsBackupsService,
    @Optional() store?: ResetState,
    @Optional() private readonly ownership?: CredentialSynchronization,
    @Optional() private readonly lifecycle?: AppLifecycleService,
  ) {
    this.store = store ?? new ResetState(config.get('directories').dataDir);
  }
  async onModuleInit() {
    if (coreCaptureRecoveryRequired()) return;
    try {
      const journal = await this.store.active();
      if (journal?.version === 2) {
        setResetRecoveryRequired(true);
        return;
      }
      if (journal?.phase === 'complete') await this.completeBackupOwnership(journal);
      setResetRecoveryRequired(Boolean(journal && journal.phase !== 'complete'));
    } catch {
      setResetRecoveryRequired(true);
    }
  }

  async options(request: Request, body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'accounts' && key !== 'eraseApps'))
      throw invalid();
    const { accounts, eraseApps } = resetScope(body as Record<string, unknown>);
    return this.passkeys.sensitiveOptions(request, resetBinding(accounts, eraseApps));
  }
  async accept(request: Request, body: unknown, recovery = false) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
    const value = body as Record<string, unknown>;
    const { accounts, eraseApps } = resetScope(value);
    const passwordMethod = value.method === 'password';
    const sentinel = value.method === 'sentinel' && !recovery;
    const allowed = sentinel
      ? ['accounts', 'confirmation', 'method', 'recoveryToken']
      : ['accounts', 'eraseApps', 'confirmation', 'method', 'totpCode', ...(passwordMethod ? ['password'] : ['challengeId', 'response'])];
    if (
      typeof value.confirmation !== 'string' ||
      value.confirmation.trim().toUpperCase() !== (eraseApps ? 'ERASE DATA' : accounts === 'remove' ? 'REMOVE ACCOUNTS' : 'RESET ORBIS') ||
      (!sentinel && !passwordMethod && value.method !== 'passkey') ||
      Object.keys(value).some((key) => !allowed.includes(key))
    )
      throw invalid();
    if (value.totpCode !== undefined && (typeof value.totpCode !== 'string' || !/^\d{6}$/.test(value.totpCode))) throw invalid();
    const before = await this.auth.operatorActionContext(request);
    if (sentinel) requireRecovery(before, value.recoveryToken);
    else if (passwordMethod) {
      if (typeof value.password !== 'string' || !value.password || value.password.length > 1024) throw invalid();
      await this.auth.verifySensitiveAction(before.userId, value.password, value.totpCode as string | undefined);
    } else
      await this.passkeys.verifySensitive(request, resetBinding(accounts, eraseApps), {
        challengeId: value.challengeId,
        response: value.response,
        ...(value.totpCode ? { totpCode: value.totpCode } : {}),
      });
    if (!sameActor(before, await this.auth.operatorActionContext(request)))
      throw new ConflictException('Your sign-in changed. Confirm this reset again.');
    const stored = await this.store.read();
    if (stored?.version === 2) throw new ConflictException('This reset archive needs local recovery review.');
    const pending = recovery ? stored : null;
    const eligible = (state: string) =>
      recovery
        ? state === 'resetting' && pending?.phase !== 'complete' && pending?.accounts === accounts && Boolean(pending.eraseApps) === eraseApps
        : state === 'idle';
    const operation = await readOperationStatus();
    if (this.busy || (recovery ? backupMaintenanceOutsideResetActive() : backupMaintenanceActive()) || !eligible(operation.state))
      throw new ConflictException('Wait for the current system operation to finish, or recover its original reset choice.');
    if (eraseApps && !this.lifecycle) throw new ServiceUnavailableException('App removal is unavailable.');
    this.busy = true;
    let release: (() => void) | undefined;
    let lease: (() => Promise<void>) | undefined;
    let ownership: OwnershipWriteLease | undefined;
    const journalId = pending?.id ?? randomUUID();
    let removalIntent: LegacyResetJournal | undefined;
    const readUsers = async () => {
      const users = (await this.db.select({ id: user.id }).from(user)).map((account) => account.id);
      if (!users.includes(before.userId)) throw new ConflictException('Your account changed. Confirm this reset again.');
      return users;
    };
    const prepareJournal = async (): Promise<LegacyResetJournal> => {
      lease = await this.store.acquireLease();
      const users = await readUsers();
      if (pending && users.some((id) => !pending.users.includes(id)))
        throw new ConflictException('Accounts changed since this reset. Local recovery review is required.');
      const targets = eraseApps && this.lifecycle && !pending ? await this.lifecycle.resetInventory() : undefined;
      return pending
        ? { ...pending, controller: os.hostname(), phase: 'prepared' }
        : {
            version: 1,
            id: journalId,
            controller: os.hostname(),
            accounts,
            users,
            ...(targets ? { eraseApps: targets } : {}),
            phase: 'prepared',
            createdAt: Date.now(),
          };
    };
    const verifyAdmission = async (prepared?: LegacyResetJournal) => {
      const state = (await readOperationStatus()).state;
      if (
        (prepared ? state !== 'resetting' || !isDeepStrictEqual(await this.store.read(), prepared) : !eligible(state)) ||
        !sameActor(before, await this.auth.operatorActionContext(request))
      )
        throw new ConflictException('Server state changed. Confirm this reset again.');
    };
    try {
      if (accounts === 'remove') {
        // Root's durable hold spans reconciliation outside this process gate;
        // reconciliation owns a separate backup-mutation scope and can wait
        // for earlier custody work that itself needs credentialWriters.
        await credentialWriters.run(async () => {
          await verifyAdmission();
          if (!this.ownership) throw new ServiceUnavailableException('Account ownership could not be verified. Check recovery before trying again.');
          if (!pending) await this.ownership.requireAccountRemovalAdmission();
          // Both Root's grant and reconciliation need a durable reset ID to recover from an interruption.
          const prepared = await prepareJournal();
          await this.store.save(prepared, stored);
          removalIntent = prepared;
          await verifyAdmission(prepared);
          ownership = await this.ownership.beginOwnership('account-removal', {
            requestId: createHash('sha256').update(`orbis-main-account-removal-v1:${journalId}`).digest('hex'),
            replay: Boolean(pending),
          });
          // Reconciliation can itself mutate ownership. Root's hold must precede
          // it, not just the later SQL deletion. A retry retains earlier writes.
          if (pending) await ownership.verifyCurrent();
          else await ownership.beforeWrite();
        });
        const enterReconciliation = recovery ? enterResetOwnershipReconciliation : undefined;
        await this.bundles.reconcileResetOwnership(before.userId, request, enterReconciliation);
        await this.machine.reconcileResetOwnership(before.userId, request, enterReconciliation);
      }
      try {
        // The drain has its own deadline. An unrelated backup cancellation
        // message would hide the active-operation conflict from the operator.
        release = await acquireBackupMaintenance(new AbortController().signal);
      } catch (error) {
        if (error instanceof BackupDrainBusyError) {
          const message =
            ownership && ownership.outcome.writes !== 'not-started'
              ? 'Reset could not start while another system operation was running. Review account recovery before trying again.'
              : 'Reset could not start while another system operation was running. Let it finish, then try again.';
          throw new ConflictException(message);
        }
        throw error;
      }
      await verifyAdmission(removalIntent);
      if (ownership) await ownership.verifyCurrent();
      const journal = removalIntent ?? (await prepareJournal());
      const users = removalIntent ? await readUsers() : journal.users;
      if (removalIntent && users.some((id) => !journal.users.includes(id)))
        throw new ConflictException('Accounts changed since this reset. Local recovery review is required.');
      await this.store.preflight(journal);
      await this.keys.snapshot();
      await this.cluster.read();
      await this.machine.preferences();
      await this.backups.settings();
      if (journal.accounts === 'remove') {
        await this.bundles.prepareResetOwnership(journal);
        await this.machine.prepareResetOwnership(journal, users);
      }
      if (!removalIntent) await this.store.save(journal, stored);
      const unlock = release;
      const unlockLease = lease;
      if (!unlockLease) throw new Error('Reset storage lease was lost.');
      release = undefined;
      lease = undefined;
      setResetOperationActive(true);
      notifyResetStarted();
      let started = false;
      return {
        job: { id: journal.id, state: 'resetting' as const },
        start: () => {
          if (started) return;
          started = true;
          void this.run(journal, ownership).finally(async () => {
            try {
              await unlockLease();
            } catch {
              setResetRecoveryRequired(true);
            }
            this.busy = false;
            unlock();
            setResetOperationActive(false);
            notifyClientStatusChanged();
          });
        },
      };
    } catch (error) {
      if (removalIntent) {
        setResetRecoveryRequired(true);
        await this.store.save({ ...removalIntent, phase: 'recovery' }, removalIntent).catch(() => undefined);
      }
      this.busy = false;
      throw error;
    } finally {
      try {
        await lease?.();
      } finally {
        release?.();
      }
    }
  }
  async resumePending() {
    let journal: ResetJournal | null;
    try {
      journal = await this.store.read();
    } catch {
      setResetRecoveryRequired(true);
      return;
    }
    if (journal?.version === 2) {
      setResetRecoveryRequired(true);
      return;
    }
    if (!journal || journal.phase === 'complete') {
      try {
        if (journal) await this.completeBackupOwnership(journal);
        setResetRecoveryRequired(false);
      } catch {
        setResetRecoveryRequired(true);
      }
      return;
    }
    if ((await readOperationStatus()).state !== 'resetting') {
      setResetRecoveryRequired(true);
      return;
    }
    // Imported journals and interrupted intent never grant permission to mutate this controller.
    // A receipt is committed with the database change, so finishing its journal needs no further reset.
    const [receipt] = await this.db.select().from(orbisResetReceipt).where(eq(orbisResetReceipt.id, journal.id));
    if (receipt) {
      try {
        const complete = completedJournal(journal);
        await this.store.save(complete);
        await this.completeBackupOwnership(complete);
        setResetRecoveryRequired(false);
      } catch {
        setResetRecoveryRequired(true);
      }
    } else {
      await this.store.save({ ...journal, phase: 'recovery' }).catch(() => undefined);
      setResetRecoveryRequired(true);
    }
  }
  private async completeBackupOwnership(journal: ResetJournal) {
    if (journal.version === 2) throw new Error('This reset archive needs recovery verification before ownership can change.');
    if (journal.accounts !== 'remove') return;
    let receipt: Promise<boolean> | undefined;
    const verifyReceipt = () => {
      receipt ??= this.db
        .select()
        .from(orbisResetReceipt)
        .where(eq(orbisResetReceipt.id, journal.id))
        .then((receipts) => receipts.some((row) => row.id === journal.id));
      return receipt;
    };
    await this.bundles.completeResetOwnership(journal, verifyReceipt);
    await this.machine.completeResetOwnership(journal, verifyReceipt);
  }
  private async run(journal: LegacyResetJournal, ownership?: OwnershipWriteLease) {
    return credentialWriters.run(async () => {
      try {
        if (journal.accounts === 'remove') {
          if (!ownership) throw new ServiceUnavailableException('Reset ownership requires recovery review.');
          await ownership.verifyCurrent();
        }
        if (journal.eraseApps) {
          if (!this.lifecycle || !ownership) throw new Error('App removal is unavailable.');
          const verify = async () => {
            await ownership.verifyCurrent();
            if (!isDeepStrictEqual(await this.store.read(), journal)) throw new Error('Reset intent changed.');
          };
          if (journal.eraseApps.length) setResetStep('apps');
          await this.lifecycle.eraseResetApps(journal.eraseApps, verify);
          await verify();
        }
        setResetStep('settings');
        await this.automatic.resetOrbisPreferences();
        const { version: _version, revision: _revision, ...defaults } = defaultTimeMachinePreferences();
        await this.machine.updatePreferences({ ...defaults, expectedRevision: (await this.machine.preferences()).revision });
        await this.cluster.transaction(async (state) => {
          delete state.invite;
          await this.sync.transaction(state.id, (sync) => {
            sync.revision++;
            sync.receiving = { revision: sync.receiving.revision + 1, userId: null, categories: [], trustRevision: null };
            sync.plans = [];
            sync.receipts = {};
          });
        });
        await this.config.setUserSettings({
          advancedSettings: false,
          allowAutoThemes: true,
          guestDashboard: false,
          themeBase: 'light',
          themeColor: 'blue',
        });
        await this.store.save({ ...journal, phase: 'preferences' });
        await this.store.erasePreferences(journal);
        if (journal.accounts === 'remove') {
          setResetStep('sessions');
          for (const id of journal.users) await this.sessions.destroyAllSessionsByUserId(id);
          await this.keys.change((state) => {
            for (const id of journal.users) delete state.users[id];
          });
        }
        await this.store.save({ ...journal, phase: 'accounts' });
        await this.db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(7301001)`);
          setResetStep(journal.accounts === 'remove' ? 'accounts' : 'links');
          await tx.delete(link).where(inArray(link.userId, journal.users));
          if (journal.accounts === 'remove') await tx.delete(user).where(inArray(user.id, journal.users));
          else await tx.update(user).set({ hasSeenWelcome: false, locale: 'en' }).where(inArray(user.id, journal.users));
          await tx
            .insert(orbisResetReceipt)
            .values({ id: journal.id, completedAt: Math.floor(Date.now() / 1000) })
            .onConflictDoNothing();
        });
        setResetStep('finishing');
        const complete = completedJournal(journal);
        await this.store.save(complete);
        await this.completeBackupOwnership(complete);
        if (journal.accounts === 'remove') {
          if (!ownership) throw new ServiceUnavailableException('Reset ownership requires recovery review.');
          await ownership.finishCommitted();
        }
        setResetRecoveryRequired(false);
      } catch {
        // Keep the operation authoritative after a partial write. An ordinary reload cannot dismiss it.
        await this.store.save({ ...journal, phase: 'recovery' }).catch(() => undefined);
        setResetRecoveryRequired(true);
      }
    });
  }
}
