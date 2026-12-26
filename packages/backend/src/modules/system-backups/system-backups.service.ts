import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { BadRequestException, ConflictException, Injectable, Optional } from '@nestjs/common';
import type { Request } from 'express';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AccountSecurityService } from '../auth/account-security.service';
import { AuthService } from '../auth/auth.service';
import { ResetState } from '../system-reset/reset-state';
import { authorizeBackupActionSession } from './backup-session-authorization';
import { HostBackups, type HostBackup } from './host-backups';

type Credentials = { password: string; totpCode?: string };

export type TransferArchiveGrant = Readonly<{
  requestId: string;
  backupId: string;
  ready: Promise<{ bytes: number }>;
  progress: () => { stage: string; completedBytes: number; totalBytes: number | null };
  open: (offset?: number) => Promise<{ stream: Readable; bytes: number }>;
  cancel: () => Promise<void>;
}>;

const statuses = { waiting: 'running', working: 'running', ready: 'succeeded', failed: 'failed', cancelled: 'cancelled' } as const;
const steps = {
  prepare: { stage: 'preparing', message: 'Preparing the backup.' },
  database: { stage: 'database', message: 'Copying the database.' },
  copy: { stage: 'copying', message: 'Copying settings and app data.' },
  seal: { stage: 'encrypting', message: 'Finishing the backup file.' },
} as const;

function exportJob(backup: HostBackup) {
  const status = statuses[backup.state];
  const { stage, message } = steps[backup.step as keyof typeof steps] ?? { stage: 'complete' as const, message: '' };
  const outcome = {
    running: message,
    succeeded: ['The backup is ready.', ...backup.notes].join(' '),
    failed: 'The backup failed.',
    cancelled: 'The backup was cancelled.',
  };
  return {
    id: backup.id,
    status,
    stage: status === 'succeeded' ? ('complete' as const) : stage,
    createdAt: backup.created,
    updatedAt: backup.changed,
    ...(backup.expires ? { expiresAt: backup.expires } : {}),
    completedBytes: backup.state === 'ready' ? backup.size : backup.done,
    totalBytes: backup.state === 'ready' ? backup.size : backup.total,
    message: (backup.reason ?? outcome[status]).slice(0, 1024),
    ...(backup.local ? { local: true as const } : {}),
    ...(backup.label ? { label: backup.label } : {}),
  };
}

@Injectable()
export class SystemBackupsService {
  private readonly security: AccountSecurityService;

  constructor(
    private readonly host: HostBackups,
    private readonly auth: AuthService,
    private readonly config: ConfigurationService,
    @Optional() security?: AccountSecurityService,
  ) {
    this.security = security ?? new AccountSecurityService(config);
  }

  async list() {
    const [{ hours, backups }, reset] = await Promise.all([this.host.list(), new ResetState(this.config.get('directories').dataDir).read()]);
    return {
      ...(reset?.phase === 'complete' ? { resetGeneration: { id: reset.id, createdAt: reset.createdAt } } : {}),
      available: true,
      retentionHours: hours,
      jobs: backups.filter((backup) => backup.origin === 'made').map(exportJob),
    };
  }

  async cancel(id: string) {
    await this.host.find(id, 'made');
    return exportJob(await this.host.ask('cancel', { id }));
  }

  async remove(id: string) {
    await this.host.find(id, 'made');
    return this.host.ask<{ removed: true }>('remove', { id });
  }

  async authorize(owner: number, request: Request, credentials?: Credentials) {
    await authorizeBackupActionSession(this.auth, this.security, request, owner, credentials);
  }

  async downloadForSession(id: string, owner: number, request: Request, credentials?: Credentials) {
    await this.authorize(owner, request, credentials);
    return this.host.open(id);
  }

  async create(owner: number, request: Request, credentials: Credentials, passphrase: string) {
    const actor = await this.auth.operatorActionContext(request);
    if (actor.userId !== owner) throw new ConflictException('Sign in again before creating a backup.');
    return exportJob(await this.make(owner, credentials, passphrase));
  }

  private async make(owner: number, { password, totpCode }: Credentials, passphrase: string) {
    await this.auth.verifySensitiveAction(owner, password, totpCode);
    return this.host.ask('', { owner, password: passphrase });
  }

  async startTransferExport(
    owner: number,
    { password, totpCode }: Credentials,
    passphrase: string,
    requestId: string,
    expiresAt: number,
  ): Promise<TransferArchiveGrant> {
    if (expiresAt <= Date.now()) throw new BadRequestException('The approved restore request expired.');
    let backup = await this.make(owner, { password, totpCode }, passphrase);
    const { id } = backup;
    let revoked = false;
    let output: Readable | undefined;
    const requireValid = () => {
      if (revoked || Date.now() >= expiresAt) throw new ConflictException('The approved restore request expired.');
    };
    const cancel = async () => {
      if (revoked) return;
      revoked = true;
      clearTimeout(timer);
      output?.destroy();
      if (backup.state !== 'ready') await this.cancel(id);
    };
    const timer = setTimeout(() => void cancel().catch(() => undefined), Math.max(1, expiresAt - Date.now()));
    timer.unref();
    const ready = (async () => {
      while (backup.state === 'working') {
        await delay(1000);
        requireValid();
        backup = await this.host.find(id, 'made');
      }
      if (backup.state !== 'ready') throw new ConflictException(backup.reason ?? 'The backup could not be made.');
      return { bytes: backup.size };
    })();
    void ready.catch(() => undefined);
    return Object.freeze({
      requestId,
      backupId: id,
      ready,
      progress: () => {
        const { stage, completedBytes, totalBytes } = exportJob(backup);
        return { stage, completedBytes, totalBytes };
      },
      open: async (offset = 0) => {
        requireValid();
        output?.destroy();
        await ready;
        const opened = await this.host.open(id, offset);
        if (revoked || Date.now() >= expiresAt) {
          opened.stream.destroy();
          requireValid();
        }
        output = opened.stream;
        return opened;
      },
      cancel,
    });
  }
}
