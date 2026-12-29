import { UUID_V4 } from '@/common/values';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigurationService } from '@/core/config/configuration.service';
import { HostUpdatesService } from '../host-updates/host-updates.service';

export type HostBackup = {
  id: string;
  origin: 'made' | 'brought' | 'history' | 'taken';
  owner: number;
  state: 'waiting' | 'working' | 'ready' | 'failed' | 'cancelled';
  step: string;
  /** The app being saved now. */
  app?: string;
  created: number;
  changed: number;
  expires: number | null;
  done: number;
  total: number | null;
  /** How far all of it is. An older Host only counts bytes. */
  percent?: number | null;
  reason: string | null;
  label: string | null;
  local: boolean;
  notes: string[];
  size: number;
  openUntil?: number | null;
  review: {
    summary: {
      created: number;
      orbis: string;
      runtipi: string;
      architecture: string;
      media: boolean;
      apps: { urn: string; running: boolean }[];
      volumes: { name: string }[];
    };
    files: number;
    bytes: number;
    seal: string;
    refused: string | null;
    /** Only there if its database was really restored once for the check. */
    database?: 'restored';
  } | null;
};

export type HostRestore = {
  id: string;
  /** A backup file, or a moment in the history. */
  backup: string;
  /** Only this app is put back, and Orbis keeps running. */
  app?: string | null;
  path?: string | null;
  safetyMoment?: string | null;
  state: 'changing' | 'undoing' | 'complete' | 'undone';
  step: string;
  percent: number | null;
  reason: string | null;
  started: number;
  changed: number;
  early: boolean;
};

export function restoreUpdatedAt({ started, changed }: HostRestore) {
  return Math.max((started ?? 0) * 1000, changed);
}

export type HostBackupList = { hours: number; revision: number; backups: HostBackup[]; restore: HostRestore | null };

/** Orbis on the server makes, checks and restores backups. This is how the dashboard asks for it. */
@Injectable()
export class HostBackups {
  constructor(
    private readonly host: HostUpdatesService,
    private readonly config: ConfigurationService,
  ) {}

  history<T>(action: '/find' | '/open' | '/inspect' | '/restore', body: object) {
    return this.host.history<T>(action, body);
  }

  list() {
    return this.host.backups<HostBackupList>('');
  }

  async find(id: string, origin: HostBackup['origin']) {
    const found = UUID_V4.test(id) ? (await this.list()).backups.find((backup) => backup.id === id && backup.origin === origin) : undefined;
    if (!found) throw new NotFoundException('This backup is not on this server any more.');
    return found;
  }

  ask<T = HostBackup>(action: '' | 'receive' | 'received' | 'check' | 'inspect' | 'restore' | 'restore/cancel' | 'cancel' | 'remove', body: object) {
    return this.host.backups<T>(action && `/${action}`, body);
  }

  get directory() {
    return path.join(this.config.get('directories').dataDir, 'backups', 'orbis');
  }

  file(id: string) {
    return path.join(this.directory, id, 'backup.orbis');
  }

  async open(id: string, start = 0) {
    const backup = await this.find(id, 'made');
    if (backup.state !== 'ready') throw new ConflictException('This backup is not ready yet.');
    return this.stream(id, start);
  }

  async stream(id: string, start = 0) {
    const handle = await fs.open(this.file(id), 'r').catch(() => {
      throw new NotFoundException('This file is gone.');
    });
    const { size } = await handle.stat();
    return { stream: handle.createReadStream({ start }), bytes: size };
  }
}
