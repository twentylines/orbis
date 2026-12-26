import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { Request } from 'express';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AccountSecurityService } from '../auth/account-security.service';
import { AuthService } from '../auth/auth.service';
import { authorizeBackupRestoreSession } from './backup-session-authorization';
import { BackupImportsService } from './backup-imports.service';
import { HostBackups, type HostBackupList } from './host-backups';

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
        updatedAt: restore.changed,
        ...(backups.some(({ id, local }) => local && id === restore.backup) ? { local: true as const } : {}),
        percent: status === 'running' && restore.state === 'changing' ? restore.percent : null,
      },
    };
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
