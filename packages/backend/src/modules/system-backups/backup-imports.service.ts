import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { HostBackups, type HostBackup } from './host-backups';

type Upload = { abort: AbortController; completed: number; total: number | null };

const architecture = process.arch === 'arm64' ? 'arm64' : 'amd64';
const reserve = 256 * 1024 * 1024;

function review({ review: found }: HostBackup) {
  if (!found) return undefined;
  const { summary } = found;
  return {
    formatVersion: 3 as const,
    volumeCount: summary.volumes.length,
    mediaPolicy: summary.media ? ('included' as const) : ('preserve-destination' as const),
    createdAt: summary.created,
    orbisVersion: summary.orbis,
    runtipiVersion: summary.runtipi,
    architecture: summary.architecture as 'amd64' | 'arm64',
    fileCount: found.files,
    appCount: summary.apps.length,
    expandedBytes: found.bytes,
    manifestSha256: found.seal,
    databaseValidation: found.database === 'restored' && !found.refused ? ('validated' as const) : ('pending' as const),
    hostIdentityPolicy: 'preserve-destination' as const,
    compatibility: {
      compatible: !found.refused,
      blockers: found.refused ? ['newer-orbis' as const] : [],
      architectureChanged: summary.architecture !== architecture,
    },
  };
}

@Injectable()
export class BackupImportsService {
  private readonly uploads = new Map<string, Upload>();

  constructor(
    private readonly host: HostBackups,
    private readonly auth: AuthService,
  ) {}

  private job(backup: HostBackup) {
    const upload = this.uploads.get(backup.id);
    const checked = backup.state === 'ready' ? review(backup) : undefined;
    // The key of a checked backup is kept in memory for an hour.
    const open = checked && backup.openUntil;
    const status =
      backup.state === 'waiting' || (checked && !open)
        ? upload
          ? ('uploading' as const)
          : backup.step === 'upload'
            ? ('awaiting-upload' as const)
            : ('uploaded' as const)
        : ({ working: 'reviewing', ready: 'reviewed', failed: 'failed', cancelled: 'cancelled' } as const)[
            backup.state as Exclude<HostBackup['state'], 'waiting'>
          ];
    const messages = {
      'awaiting-upload': 'Choose an Orbis backup file.',
      uploading: 'Uploading the backup.',
      uploaded: 'The backup is on this server. Check it before restoring.',
      reviewing: 'Reading the backup.',
      reviewed: backup.review?.refused ?? 'The backup is complete and can be restored.',
      failed: 'The backup could not be read.',
      cancelled: 'Cancelled.',
    };
    const uploading = status === 'uploading' || status === 'awaiting-upload';
    return {
      id: backup.id,
      status,
      stage: uploading ? ('upload' as const) : status === 'reviewing' ? ('inspecting' as const) : ('complete' as const),
      createdAt: backup.created,
      updatedAt: backup.changed,
      completedBytes: upload?.completed ?? backup.done,
      totalBytes: upload ? upload.total : backup.total,
      uploadedBytes: upload?.completed ?? backup.size,
      message: (backup.reason ?? messages[status]).slice(0, 1024),
      ...(backup.local ? { local: true as const } : {}),
      ...(status === 'reviewed' ? { review: checked, reviewExpiresAt: open as number } : {}),
    };
  }

  async list() {
    const { backups } = await this.host.list();
    return { available: true, retentionHours: 24, jobs: backups.filter((backup) => backup.origin === 'brought').map((backup) => this.job(backup)) };
  }

  async create(owner: number, { password, totpCode }: { password: string; totpCode?: string }) {
    await this.auth.verifySensitiveAction(owner, password, totpCode);
    return this.createUpload(owner);
  }

  async createUpload(owner: number, from?: string) {
    return this.job(await this.host.ask('receive', { owner, from }));
  }

  /** The dashboard writes the file. The server then looks at it. */
  async receive(id: string, source: Readable, length?: string, signal?: AbortSignal) {
    const total = length === undefined ? null : Number(length);
    if (total !== null && (!Number.isSafeInteger(total) || total < 52)) throw new BadRequestException('Choose a complete Orbis backup file.');
    const upload: Upload = { abort: new AbortController(), completed: 0, total };
    const stop = signal ? AbortSignal.any([upload.abort.signal, signal]) : upload.abort.signal;
    // Taken before anything is awaited, and kept until the server has the file.
    if (this.uploads.has(id)) throw new ConflictException('This backup is already being uploaded.');
    this.uploads.set(id, upload);
    let received: HostBackup;
    try {
      const backup = await this.host.find(id, 'brought');
      if (backup.state !== 'waiting' || backup.step !== 'upload') throw new ConflictException('This upload is over. Choose the backup file again.');
      const { bavail, bsize } = await fs.statfs(this.host.directory);
      if (total !== null && total + reserve > bavail * bsize)
        throw new BadRequestException(`Not enough space to receive the backup. ${total + reserve} bytes needed, ${bavail * bsize} bytes free.`);
      await this.store(this.host.file(id), source, upload, stop);
      received = await this.host.ask('received', { id });
    } finally {
      this.uploads.delete(id);
    }
    return this.job(received);
  }

  private async store(file: string, source: Readable, upload: Upload, signal: AbortSignal) {
    const partial = `${file}.part`;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        upload.completed += chunk.length;
        done(null, chunk);
      },
    });
    try {
      await fs.rm(partial, { force: true });
      await pipeline(source, count, createWriteStream(partial, { flags: 'wx', mode: 0o600, flush: true }), { signal });
      if (upload.total !== null && upload.completed !== upload.total) throw new Error('The upload is not complete.');
      signal.throwIfAborted();
      await fs.rename(partial, file);
    } catch (error) {
      await fs.rm(partial, { force: true });
      if (error instanceof BadRequestException) throw error;
      if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') {
        const { bavail, bsize } = await fs.statfs(this.host.directory);
        const needed = upload.total === null ? '' : ` ${upload.total + reserve} bytes needed,`;
        throw new BadRequestException(`The disk filled up.${needed} ${bavail * bsize} bytes free.`);
      }
      throw new BadRequestException('The backup upload did not finish. Choose the file again.');
    }
  }

  /** Brings a backup that is already on this server. */
  async use(owner: number, from: string) {
    const { id } = await this.host.ask('receive', { owner, from });
    return this.job(await this.host.ask('received', { id }));
  }

  async review(id: string, password?: string) {
    await this.host.find(id, 'brought');
    return this.job(await this.host.ask('check', { id, password }));
  }

  private abort(id: string) {
    this.uploads.get(id)?.abort.abort();
  }

  async cancel(id: string) {
    await this.host.find(id, 'brought');
    this.abort(id);
    return this.job(await this.host.ask('cancel', { id }));
  }

  async remove(id: string) {
    await this.host.find(id, 'brought');
    this.abort(id);
    return this.host.ask<{ removed: true }>('remove', { id });
  }
}
