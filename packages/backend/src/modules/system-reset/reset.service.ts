import { isRecord } from '@/common/values';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  acquireBackupMaintenance,
  BackupDrainBusyError,
  enterBackupMutation,
  resetOperationActive,
  setResetOperationActive,
  setResetRecoveryRequired,
  setResetStep,
} from '@/common/backup-maintenance';
import { notifyClientStatusChanged, notifyResetStarted } from '@/common/restoration-status';
import { ConfigurationService } from '@/core/config/configuration.service';
import { DATABASE, type Database } from '@/core/database/database.module';
import { link, orbisResetReceipt, user } from '@/core/database/drizzle/schema';
import { AppLifecycleService } from '../app-lifecycle/app-lifecycle.service';
import { AssistantService } from '../assistant/assistant.service';
import { AuthService } from '../auth/auth.service';
import { credentialWriters } from '../auth/credential-writers';
import { PasskeyService } from '../auth/passkey.service';
import { PasskeyStore } from '../auth/passkey.store';
import { SessionManager } from '../auth/session.manager';
import { ClusterStateService } from '../cluster/cluster-state.service';
import { ClusterSyncStore } from '../cluster/cluster-sync.store';
import { AutomaticUpdatesService } from '../host-updates/automatic-updates.service';
import { UserRepository } from '../user/user.repository';
import { requireRecovery } from './recovery-session';
import { resetActionBinding, ResetState, type ResetAccounts, type ResetJournal } from './reset-state';

type Actor = Awaited<ReturnType<AuthService['operatorActionContext']>>;

const invalid = () => new BadRequestException('Choose a reset option and enter its confirmation phrase.');
const sameActor = (a: Actor, b: Actor) => a.userId === b.userId && a.sessionBinding === b.sessionBinding && a.securityBinding === b.securityBinding;

function resetScope(value: Record<string, unknown>): { accounts: ResetAccounts; eraseApps: boolean } {
  const { accounts, eraseApps } = value;
  if (accounts !== 'keep' && accounts !== 'remove') throw invalid();
  if ('eraseApps' in value && (eraseApps !== true || accounts !== 'remove')) throw invalid();
  return { accounts, eraseApps: eraseApps === true };
}
function fields(body: unknown, allowed: string[]) {
  if (!isRecord(body) || Object.keys(body).some((key) => !allowed.includes(key))) throw invalid();
  return body as Record<string, unknown>;
}

@Injectable()
export class ResetService {
  private readonly logger = new Logger(ResetService.name);
  private readonly store: ResetState;
  private listening = false;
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
    private readonly lifecycle: AppLifecycleService,
    private readonly users: UserRepository,
    private readonly assistant: AssistantService,
  ) {
    this.store = new ResetState(config.get('directories').dataDir);
  }

  async options(request: Request, body: unknown) {
    const { accounts, eraseApps } = resetScope(fields(body, ['accounts', 'eraseApps']));
    return this.passkeys.sensitiveOptions(request, resetActionBinding(accounts, eraseApps));
  }

  private async confirm(request: Request, body: unknown, scope: ReturnType<typeof resetScope>, sentinelAllowed: boolean) {
    const { method, confirmation } = body as Record<string, unknown>;
    const sentinel = method === 'sentinel' && sentinelAllowed && scope.accounts === 'keep';
    const proof = sentinel ? ['recoveryToken'] : method === 'password' ? ['password', 'totpCode'] : [];
    const value = fields(body, [
      'accounts',
      'eraseApps',
      'confirmation',
      'method',
      ...(method === 'passkey' ? ['challengeId', 'response', 'totpCode'] : proof),
    ]);
    const phrase = scope.eraseApps ? 'ERASE DATA' : scope.accounts === 'remove' ? 'REMOVE ACCOUNTS' : 'RESET ORBIS';
    if (typeof confirmation !== 'string' || confirmation.trim().toUpperCase() !== phrase) throw invalid();
    if (value.totpCode !== undefined && (typeof value.totpCode !== 'string' || !/^\d{6}$/.test(value.totpCode))) throw invalid();
    const actor = await this.auth.operatorActionContext(request);
    if (sentinel) await requireRecovery(value.recoveryToken);
    else if (method === 'password') {
      if (typeof value.password !== 'string' || !value.password || value.password.length > 1024) throw invalid();
      await this.auth.verifySensitiveAction(actor.userId, value.password, value.totpCode as string | undefined);
    } else if (method === 'passkey')
      await this.passkeys.verifySensitive(request, resetActionBinding(scope.accounts, scope.eraseApps), {
        challengeId: value.challengeId,
        response: value.response,
        ...(value.totpCode ? { totpCode: value.totpCode } : {}),
      });
    else throw invalid();
    if (!sameActor(actor, await this.auth.operatorActionContext(request)))
      throw new ConflictException('Your sign-in changed. Confirm this reset again.');
    return actor;
  }

  async accept(request: Request, body: unknown, recovery = false) {
    if (!isRecord(body)) throw invalid();
    const scope = resetScope(body as Record<string, unknown>);
    const actor = await this.confirm(request, body, scope, !recovery);
    if (resetOperationActive()) throw new ConflictException('Orbis is already being reset.');
    let release: (() => void) | undefined;
    try {
      release = await acquireBackupMaintenance();
      if (!sameActor(actor, await this.auth.operatorActionContext(request)))
        throw new ConflictException('Your sign-in changed. Confirm this reset again.');
      const journal: ResetJournal = {
        version: 1,
        id: randomUUID(),
        accounts: scope.accounts,
        users: (await this.db.select({ id: user.id }).from(user)).map(({ id }) => id),
        ...(scope.eraseApps ? { eraseApps: await this.lifecycle.resetInventory() } : {}),
        phase: 'prepared',
        createdAt: Date.now(),
      };
      await this.store.save(journal);
      const unlock = release;
      release = undefined;
      setResetOperationActive(true);
      notifyResetStarted();
      let started = false;
      return {
        job: { id: journal.id, state: 'resetting' as const },
        start: () => {
          if (started) return;
          started = true;
          void this.finish(journal, unlock);
        },
      };
    } catch (error) {
      if (error instanceof BackupDrainBusyError)
        throw new ConflictException('Reset could not start while another system operation was running. Let it finish, then try again.');
      throw error;
    } finally {
      release?.();
    }
  }

  /** The operator confirmed this reset before the restart, and every step can run twice. */
  async resumePending() {
    const journal = await this.store.read();
    if (journal && journal.phase !== 'complete') {
      const release = await acquireBackupMaintenance();
      setResetOperationActive(true);
      await this.finish(journal, release);
    }
  }

  async afterListen() {
    this.listening = true;
    await this.releaseRecovery();
  }

  private async releaseRecovery() {
    if (!this.listening) return;
    const release = enterBackupMutation('Checking registration after reset');
    if (!release) return;
    try {
      const journal = await this.store.read();
      if (journal?.phase !== 'complete' || journal.accounts !== 'remove') return;
      if (!(await this.users.getFirstOperator())) await this.store.forgetAccounts();
    } catch (error) {
      this.logger.error('Could not check registration after reset.', error);
    } finally {
      release();
    }
  }

  private async finish(journal: ResetJournal, unlock: () => void) {
    try {
      await credentialWriters.run(() => this.run(journal));
      setResetRecoveryRequired(false);
    } catch (error) {
      this.logger.error('Reset did not finish.', error);
      setResetRecoveryRequired(true);
      await this.store.save({ ...journal, phase: 'recovery' }).catch(() => undefined);
    } finally {
      unlock();
      setResetOperationActive(false);
      notifyClientStatusChanged();
    }
    await this.releaseRecovery();
  }

  private async run(journal: ResetJournal) {
    const [done] = await this.db.select().from(orbisResetReceipt).where(eq(orbisResetReceipt.id, journal.id));
    if (!done) {
      if (journal.eraseApps?.length) {
        setResetStep('apps');
        await this.lifecycle.eraseResetApps(journal.eraseApps);
      }
      setResetStep('settings');
      await this.automatic.resetOrbisPreferences();
      await this.cluster.unpair();
      await this.cluster.transaction(async (state) => {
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
      if (journal.accounts === 'remove') await this.assistant.forget();
      await this.store.erasePreferences(journal);
      if (journal.accounts === 'remove') {
        setResetStep('sessions');
        for (const id of journal.users) await this.sessions.destroyAllSessionsByUserId(id);
        await this.keys.change((state) => {
          for (const id of journal.users) delete state.users[id];
        });
      }
      await this.store.save({ ...journal, phase: 'accounts' });
      if (journal.accounts === 'remove') await this.store.keepAccounts();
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
      await this.users.onCredentialsCommitted?.();
    }
    setResetStep('finishing');
    const { eraseApps: _apps, ...rest } = journal;
    await this.store.save({ ...rest, phase: 'complete' });
  }
}
