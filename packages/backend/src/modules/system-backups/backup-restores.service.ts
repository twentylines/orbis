import type { SetupHistory, SetupReview, SetupSource, SetupRestoreJob } from '@runtipi/common/types';
import type { HostHistory, HostLook } from './history.service';
import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { Request } from 'express';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AccountSecurityService } from '../auth/account-security.service';
import { AuthService } from '../auth/auth.service';
import { authorizeBackupRestoreSession } from './backup-session-authorization';
import { BackupImportsService } from './backup-imports.service';
import { HostBackups, type HostBackupList, type HostRestore, restoreUpdatedAt } from './host-backups';

type Credentials = { password: string; totpCode?: string };

const statuses = { changing: 'running', undoing: 'running', complete: 'succeeded', undone: 'rolled-back' } as const;
const messages: Record<string, string> = {
  prepare: 'Preparing the restore.',
  open: 'Opening the backup. Orbis keeps running until it is ready.',
  stop: 'Stopping Orbis and its apps.',
  replace: 'Putting the backup in place.',
  start: 'Starting Orbis with the restored data.',
  check: 'Making sure everything works.',
};

@Injectable()
export class BackupRestoresService {
  private readonly security: AccountSecurityService;

  constructor(
    private readonly host: HostBackups,
    private readonly auth: AuthService,
    private readonly imports: BackupImportsService,
    config: ConfigurationService,
    @Optional() security?: AccountSecurityService,
  ) {
    this.security = security ?? new AccountSecurityService(config);
  }

  private job({ restore, backups }: Pick<HostBackupList, 'restore' | 'backups'>) {
    // The dashboard keeps running while a single app goes back.
    if (!restore || restore.app) return { job: null };
    const status = statuses[restore.state];
    const message =
      status === 'succeeded'
        ? 'The restored server is ready.'
        : status === 'rolled-back'
          ? `The backup was not restored. ${restore.reason ?? ''} Everything is as it was before.`
          : restore.state === 'undoing'
            ? 'Going back to what you had.'
            : (messages[restore.step] ?? 'Restoring the backup.');
    return {
      job: {
        id: restore.id,
        status,
        stage: restore.state === 'undoing' ? 'recovering' : status === 'running' ? restore.step : 'complete',
        message: message.replaceAll(/\s+/g, ' ').slice(0, 1024),
        canCancel: restore.state === 'changing' && restore.early,
        updatedAt: restoreUpdatedAt(restore),
        ...(backups.some(({ id, local }) => local && id === restore.backup) ? { local: true as const } : {}),
        percent: status === 'running' && restore.state === 'changing' ? restore.percent : null,
      },
    };
  }

  find(input: { folder?: string }) {
    return this.host.history<{ folders: string[] }>('/find', input);
  }

  async open(owner: number, folder: string, key: string, credentials: Credentials): Promise<SetupHistory> {
    await this.auth.verifySensitiveAction(owner, credentials.password, credentials.totpCode);
    const result = await this.host.history<{
      history: string;
      until: number;
      moments: (HostHistory['moments'][number] & { serverName?: string; bytes?: number })[];
    }>('/open', { owner, folder, key });
    return {
      history: result.history,
      until: result.until,
      moments: result.moments.map(({ id, at, serverName, bytes, parts, whole }) => ({
        id,
        at,
        serverName: serverName ?? null,
        bytes: bytes ?? null,
        whole,
        apps: parts.flatMap(({ app }) => (app ? [app] : [])),
      })),
    };
  }

  async check(owner: number, source: SetupSource): Promise<SetupReview> {
    if ('history' in source) {
      const review = await this.host.history<HostLook & { media: boolean }>('/inspect', { owner, history: source.history, id: source.moment });
      return {
        source,
        until: review.until,
        version: review.orbis,
        bytes: review.bytes,
        apps: review.apps.map(({ app }) => app),
        gone: review.gone,
        notes: review.notes,
        media: review.media,
        accounts: 'from-backup',
      };
    }
    const backup = await this.host.find(source.importId, 'brought');
    const { review, openUntil } = backup;
    if (backup.state !== 'ready' || !review || !openUntil || openUntil <= Date.now() || review.seal !== source.manifestSha256)
      throw new BadRequestException('Check this backup file again before restoring it.');
    if (review.refused) throw new BadRequestException(review.refused);
    const { gone } = await this.host.ask<{ gone: string[] }>('inspect', { id: source.importId, seal: source.manifestSha256 });
    const { summary } = review;
    return {
      source,
      until: openUntil,
      version: summary.orbis,
      bytes: review.bytes,
      apps: summary.apps.map(({ urn }) => urn),
      gone,
      notes: backup.notes,
      media: summary.media,
      accounts: 'from-backup',
    };
  }

  async replace(owner: number, request: Request, source: SetupSource, credentials?: Credentials): Promise<{ job: SetupRestoreJob | null }> {
    await authorizeBackupRestoreSession(this.auth, this.security, request, owner, credentials);
    if ('importId' in source) await this.host.find(source.importId, 'brought');
    const restore =
      'history' in source
        ? await this.host.history<HostRestore>('/restore', { owner, history: source.history, id: source.moment })
        : await this.host.ask<HostRestore>('restore', { id: source.importId, seal: source.manifestSha256 });
    return this.job({ restore, backups: [] });
  }

  async progress(id: string) {
    const restore = await this.current(id);
    if (restore.app) throw new NotFoundException('This restore is over.');
    const { job } = this.job({ restore, backups: [] });
    if (!job) throw new NotFoundException('This restore is over.');
    const message = job.status === 'rolled-back' ? 'Restore failed. Sign in to see what happened.' : job.message;
    return { job: { ...job, message, canCancel: false } };
  }

  async status() {
    return this.job(await this.host.list());
  }

  private async current(id: string) {
    const list = await this.host.list();
    if (list.restore?.id !== id) throw new NotFoundException('This restore is over.');
    return list.restore;
  }

  async start(importId: string, owner: number, request: Request, credentials: Credentials | undefined, seal: string) {
    await authorizeBackupRestoreSession(this.auth, this.security, request, owner, credentials);
    await this.host.find(importId, 'brought');
    await this.host.ask('restore', { id: importId, seal });
    return this.status();
  }

  async cancel(id: string, owner: number, request: Request, credentials: Credentials | undefined) {
    await authorizeBackupRestoreSession(this.auth, this.security, request, owner, credentials);
    await this.current(id);
    await this.host.ask('restore/cancel', { id });
    return this.status();
  }

  /** The same file again, for example after a restore that did not work. */
  async reuse(id: string, owner: number) {
    const { backup } = await this.current(id);
    return this.imports.use(owner, backup);
  }
}
