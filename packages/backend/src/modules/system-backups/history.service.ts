import type { AppUrn } from '@runtipi/common/types';
import { ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { type } from 'arktype';
import type { Request } from 'express';
import { UUID_V4 } from '@/common/values';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AccountSecurityService } from '../auth/account-security.service';
import { AuthService } from '../auth/auth.service';
import { arrangedPreferences } from '../desktop-preferences/desktop-preferences.service';
import { metadata } from '../desktop-preferences/desktop-wallpaper.service';
import { HostUpdatesService } from '../host-updates/host-updates.service';
import { storedWidgetPlacesSchema } from '../widgets/widget-places.schema';
import { authorizeBackupActionSession, authorizeBackupRestoreSession } from './backup-session-authorization';
import { HostBackups, type HostBackup, type HostRestore, restoreUpdatedAt } from './host-backups';

type Credentials = { password: string; totpCode?: string };

export type HistorySchedule = { every: 'never' | 'day' | 'week'; day: number; hour: number; minute: number };
/** A place in a moment. Without an app it belongs to Orbis itself. */
export type HistorySpot = { moment: string; app?: AppUrn; path: string };

export type HostHistory = {
  run: HostBackup | null;
  schedule: HistorySchedule;
  zone?: { name: string | null; offsetMinutes: number } | null;
  next: number | null;
  moments: {
    id: string;
    at: number;
    why: string;
    whole: boolean;
    /** How much this moment needed. Unknown for one from an older Orbis. */
    added?: number | null;
    parts: { app: string | null; at: number; bytes?: number | null; complete: boolean; empty: boolean }[];
  }[];
  problem: string | null;
  /** There is a history, and this server has lost its recovery key. */
  locked: boolean;
  /** `folder` is one on another disk that was chosen, or none for the usual place next to Orbis. */
  place: { folder: string | null; state: 'ready' | 'away' | 'wrong' | 'full' | null; sameDisk: boolean; free: number | null };
  /** Whether somebody wrote the recovery key down, or null while there is none. */
  keySaved: boolean | null;
  restore: HostRestore | null;
};

/** What going back would replace. It has to be seen before anybody goes back, and counts until `until`. */
export type HostLook = {
  reviewId: string;
  until: number;
  orbis: string;
  installed: string;
  bytes: number;
  apps: { app: string; at: number; bytes: number; complete: boolean; empty: boolean; replaces: boolean }[];
  gone: string[];
  notes: string[];
  withoutSafety?: boolean;
};

const statuses = { waiting: 'running', working: 'running', ready: 'succeeded', failed: 'failed', cancelled: 'cancelled' } as const;
const runSteps: Record<string, string> = {
  prepare: 'Getting ready.',
  copy: 'Reading what changed. Your apps keep running.',
  database: 'Copying the database.',
  apps: 'Adding your apps. Each one stops for a moment.',
};
const restoreSteps: Record<string, string> = {
  prepare: 'Getting ready.',
  open: 'Reading the data from that time. The app keeps running.',
  stop: 'Stopping the app.',
  safety: 'Saving a safety moment before replacing your data.',
  replace: 'Putting the data in place.',
};

function percent(done: number, total: number | null) {
  return total ? Math.min(99, Math.floor((done / total) * 100)) : null;
}

function running(run: HostBackup) {
  const status = statuses[run.state];
  const message = { running: runSteps[run.step] ?? 'Working.', succeeded: '', failed: 'This did not work.', cancelled: 'This was cancelled.' };
  return {
    id: run.id,
    status,
    message: (status === 'running' ? message.running : (run.reason ?? message[status])).slice(0, 1024),
    percent: status === 'running' ? (run.percent ?? percent(run.done, run.total)) : null,
    createdAt: run.created,
    updatedAt: run.changed,
    notes: run.notes,
  };
}

/** The history of this server: earlier states of Orbis and of every app. */
@Injectable()
export class HistoryService {
  private readonly security: AccountSecurityService;

  constructor(
    private readonly host: HostUpdatesService,
    private readonly backups: HostBackups,
    private readonly auth: AuthService,
    config: ConfigurationService,
    @Optional() security?: AccountSecurityService,
  ) {
    this.security = security ?? new AccountSecurityService(config);
  }

  private describe(history: HostHistory) {
    const { run, schedule, next, moments, problem, locked, place, keySaved, restore } = history;
    // A restore of a backup file has a page of its own.
    const back = restore && (restore.app || moments.some(({ id }) => id === restore.backup)) ? restore : null;
    return {
      available: true as const,
      problem,
      locked,
      keySaved,
      place: { folder: place.folder, state: place.state, sameDisk: place.sameDisk, freeBytes: place.free },
      schedule: { every: schedule.every, day: schedule.day, hour: schedule.hour, minute: schedule.minute },
      zone: history.zone,
      next,
      run: run && { ...running(run), addedBytes: run.size, step: run.step, app: run.app ?? null, doneBytes: run.done, totalBytes: run.total },
      moments: moments.map(({ id, at, why, whole, added, parts }) => ({
        id,
        at,
        why,
        whole,
        addedBytes: added ?? null,
        apps: parts.flatMap(({ app, complete, empty, bytes }) => (app && !empty ? [{ urn: app, complete, bytes: bytes ?? null }] : [])),
      })),
      restore: back && {
        id: back.id,
        moment: back.backup,
        app: back.app ?? null,
        ...(back.path && { path: back.path }),
        safetyMoment: back.safetyMoment ?? null,
        status: ({ changing: 'running', undoing: 'running', complete: 'succeeded', undone: 'rolled-back' } as const)[back.state],
        message: this.restoreMessage(back),
        ...(back.state === 'changing' && { step: back.step }),
        ...(back.state === 'undoing' && { undoing: true as const }),
        percent: back.state === 'changing' && back.percent !== null ? Math.min(99, back.percent) : null,
        canCancel: back.state === 'changing' && back.early,
        updatedAt: restoreUpdatedAt(back),
      },
    };
  }

  private restoreMessage({ state, step, reason, app }: HostRestore) {
    if (state === 'complete') return 'The data from that time is back.';
    if (state === 'undone') return `${reason ?? 'This did not work.'} Everything is as it was before.`.slice(0, 1024);
    if (!app && state === 'changing') {
      if (step === 'open') return 'Reading the data from that time. The server keeps running.';
      if (step === 'stop') return 'Stopping Orbis and your apps.';
    }
    return state === 'undoing' ? 'Going back to what you had.' : (restoreSteps[step] ?? 'Putting the data in place.');
  }

  async read() {
    let history: HostHistory;
    try {
      history = await this.host.history<HostHistory>('');
    } catch (error) {
      const { capabilities } = await this.host.status();
      if (!capabilities?.includes('history.v1')) return { available: false as const };
      throw error;
    }
    return this.describe(history);
  }

  /** What is being saved now, or was saved last. It is asked for all the time, so it wakes no disk. */
  async last() {
    const { run } = await this.host.history<Pick<HostHistory, 'run'>>('/run').catch(() => ({ run: null }));
    return { run: run && running(run) };
  }

  async start(owner: number) {
    await this.host.history('', { owner });
    return this.read();
  }

  async cancel(id: string) {
    await this.backups.ask('cancel', { id });
    return this.read();
  }

  async choose(schedule: HistorySchedule) {
    return this.describe(await this.host.history<HostHistory>('/schedule', schedule));
  }

  async check(moment: string, app?: AppUrn, path?: string) {
    const { reviewId, until, orbis, installed, bytes, apps, gone, notes, withoutSafety } = await this.host.history<HostLook>(
      path ? '/check-item' : '/check',
      {
        id: moment,
        app,
        path,
      },
    );
    return {
      moment,
      app: app ?? null,
      ...(path && { path }),
      reviewId,
      until,
      version: orbis,
      installedVersion: installed,
      bytes,
      apps: apps.map(({ app: urn, ...part }) => ({ urn, ...part })),
      gone,
      notes,
      ...(withoutSafety && { withoutSafety }),
    };
  }

  async goBack(
    owner: number,
    request: Request,
    { moment, ...review }: { moment: string; app?: AppUrn; path?: string; reviewId: string; acceptWithoutSafety?: boolean },
    credentials?: Credentials,
  ) {
    await authorizeBackupRestoreSession(this.auth, this.security, request, owner, credentials);
    return this.putBack({ moment, ...review });
  }

  /** Whoever calls this has already made sure that the person may do it. */
  async putBack({ moment, ...review }: { moment: string; app?: AppUrn; path?: string; reviewId: string; acceptWithoutSafety?: boolean }) {
    await this.host.history(review.path ? '/back-item' : '/back', { id: moment, ...review });
    return this.read();
  }

  /** Stops putting one app back. The app then goes back to how it was. */
  async stopPuttingBack(id: string) {
    const { restore } = await this.host.history<HostHistory>('');
    if (restore?.id !== id || !restore.app) throw new NotFoundException('This restore is over.');
    await this.backups.ask('restore/cancel', { id });
    return this.read();
  }

  async forget(owner: number, request: Request, moment: string, credentials?: Credentials) {
    await authorizeBackupRestoreSession(this.auth, this.security, request, owner, credentials);
    return this.describe(await this.host.history<HostHistory>('/forget', { id: moment }));
  }

  /** Whoever has this key can read everything, so it always takes the password. */
  async key(owner: number, { password, totpCode }: Credentials) {
    await this.auth.verifySensitiveAction(owner, password, totpCode);
    return this.host.history<{ key: string }>('/key', {});
  }

  async keySaved(end: string) {
    return this.describe(await this.host.history<HostHistory>('/key/saved', { end }));
  }

  async unlock(owner: number, { password, totpCode }: Credentials, key: string) {
    await this.auth.verifySensitiveAction(owner, password, totpCode);
    return this.describe(await this.host.history<HostHistory>('/unlock', { key }));
  }

  /** Nothing is moved. The history from before stays where it is, and comes back when its place is chosen again. */
  async move(owner: number, { password, totpCode }: Credentials, folder: string | null, acceptSameDisk?: boolean) {
    await this.auth.verifySensitiveAction(owner, password, totpCode);
    return this.describe(await this.host.history<HostHistory>('/place', { folder, acceptSameDisk }));
  }

  /** The old one is put aside. It takes its key and a restic program to read it. */
  async beginNew(owner: number, { password, totpCode }: Credentials) {
    await this.auth.verifySensitiveAction(owner, password, totpCode);
    return this.describe(await this.host.history<HostHistory>('/new', {}));
  }

  search(moment: string, name: string, limit: number, app?: string) {
    return this.host.history<{
      items: { name: string; app: string | null; path: string; kind: 'file'; size: number; changed: number }[];
      more: boolean;
    }>('/search', { moment, name, limit, ...(app && { app }) });
  }

  /** How the desktop of this account was arranged then, or null when nothing says it. */
  async desk(user: number, moment: string) {
    const found = await this.host.history<{ desktop: unknown; extras: unknown; widgets: unknown }>('/desk', { moment, user });
    const widgets = storedWidgetPlacesSchema(found.widgets);
    return {
      preferences: arrangedPreferences(found.desktop, found.extras),
      widgets: (widgets instanceof type.errors ? undefined : widgets.places.home) ?? { widgets: [] },
    };
  }

  async wallpaper(user: number, moment: string, hash: string) {
    const { picture } = await this.host.history<{ picture: string | null }>('/desk', { moment, user, picture: hash });
    if (!picture) throw new NotFoundException('This wallpaper is not in the history.');
    const data = Buffer.from(picture, 'base64');
    return { data, mime: metadata(data, hash).mime };
  }

  browse(spot: HistorySpot) {
    return this.host.history<{
      items: { name: string; kind: 'folder' | 'file' | 'link'; size: number; changed: number }[];
      more: boolean;
    }>('/browse', spot);
  }

  async take(owner: number, request: Request, spot: HistorySpot, credentials?: Credentials) {
    await authorizeBackupActionSession(this.auth, this.security, request, owner, credentials);
    return this.describeTaken(await this.host.history<HostBackup>('/take', { ...spot, owner }));
  }

  private describeTaken(taken: HostBackup) {
    return { ...running(taken), name: taken.label ?? '', bytes: taken.size };
  }

  private async own(owner: number, id: string) {
    const taken = UUID_V4.test(id) ? await this.host.history<HostBackup>('/taken', { id }).catch(() => undefined) : undefined;
    if (taken?.owner !== owner) throw new NotFoundException('This file is no longer here. Choose it again.');
    return taken;
  }

  async taken(owner: number, id: string) {
    return this.describeTaken(await this.own(owner, id));
  }

  /** Whoever asked for a file showed then that they may have it. */
  async open(owner: number, id: string) {
    const taken = await this.own(owner, id);
    if (taken.state !== 'ready') throw new ConflictException('This file is not ready yet.');
    return { ...(await this.backups.stream(id)), name: taken.label ?? 'file' };
  }
}
