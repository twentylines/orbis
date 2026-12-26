import { readPrivateFile } from '@/common/read-private-file';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { PresetProblem } from '@runtipi/common/schemas/colour-presets';
import { settingsBackupRestoreSelectionSchema } from '@runtipi/common/schemas/settings-backup';
import { settingsBackupRestoreJobSchema } from '@runtipi/common/schemas/settings-backup-import';
import { settingsSchema } from '@/app.dto';
import { ConfigurationService, runtimeUserSettingsSchema } from '@/core/config/configuration.service';
import { acquireBackupDisk } from '@/common/backup-disk';
import { notifyClientStatusChanged } from '@/common/restoration-status';
import { acquireBackupMaintenance, backupMaintenanceActive, setSettingsRestoreRecoveryRequired } from '@/common/backup-maintenance';
import { AuthService } from '../auth/auth.service';
import { DesktopPreferencesService } from '../desktop-preferences/desktop-preferences.service';
import { extrasOf, withExtras } from '../desktop-preferences/desktop-preferences-extras';
import { importThemes } from '../themes/theme-export';
import { importSounds } from '../themes/sounds-export';
import { ThemeSoundsService } from '../themes/theme-sounds.service';
import { ThemeStoreService } from '../themes/theme-store.service';
import { importWidgets } from '../widgets/widget-export';
import { WidgetLibraryService } from '../widgets/widget-library.service';
import { WidgetPlacesService } from '../widgets/widget-places.service';
import { readSettingsAssetPart } from './settings-backup-assets';
import { SettingsBackupImportsService } from './settings-backup-imports.service';
import { mergeSettingsPreferences, type SettingsPreferenceSection } from './settings-backup-preferences';
import { SettingsBackupTransaction } from './settings-backup-transaction';

type Credentials = { password: string; totpCode?: string };
type Selected = Parameters<Parameters<SettingsBackupImportsService['withSelection']>[5]>[0];
type Assets = Map<SettingsPreferenceSection | 'sounds' | 'widgets', Awaited<ReturnType<typeof readSettingsAssetPart>>>;
const fail = () => new ConflictException('The settings restore could not finish. Review its status before trying again.');
const finished = (phase: string) => phase === 'complete' || phase === 'rolled-back';
const encode = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);

@Injectable()
export class SettingsBackupApplyService {
  private closing = false;
  private held = false;
  private reserved: string | null = null;
  private active?: { id: string; abort: AbortController; done: Promise<void> };
  constructor(
    private readonly config: ConfigurationService,
    private readonly auth: AuthService,
    private readonly imports: SettingsBackupImportsService,
    private readonly desktop: DesktopPreferencesService,
    private readonly themes: ThemeStoreService,
    private readonly sounds: ThemeSoundsService,
    private readonly widgetLibrary: WidgetLibraryService,
    private readonly widgetPlaces: WidgetPlacesService,
  ) {}
  private hold() {
    if (this.held) throw fail();
    this.held = true;
    return () => {
      this.held = false;
    };
  }
  private dataDir() {
    return this.config.get('directories').dataDir;
  }
  private store() {
    return path.join(this.dataDir(), 'backups', 'settings-restores');
  }
  private public(transaction: SettingsBackupTransaction) {
    const state = transaction.state;
    const terminal = finished(state.phase);
    const needsRecovery = !terminal && (state.phase === 'recovery' || (this.active?.id !== state.id && this.reserved !== state.id));
    return settingsBackupRestoreJobSchema.assert({
      id: state.id,
      status:
        state.phase === 'complete' ? 'succeeded' : state.phase === 'rolled-back' ? 'rolled-back' : needsRecovery ? 'recovery-required' : 'running',
      stage: state.phase,
      needsRecovery,
      canRollback: !terminal,
      ...(terminal && state.notes?.length ? { notes: state.notes } : {}),
    });
  }
  async status(ownerId: number) {
    const transaction = await SettingsBackupTransaction.active(this.dataDir());
    if (!transaction || transaction.state.ownerId !== ownerId) return { job: null };
    const active = this.active;
    // The durable outcome can be visible while the worker is still releasing its maintenance lease.
    if (active?.id === transaction.state.id && finished(transaction.state.phase)) await active.done;
    return { job: this.public(transaction) };
  }
  async accept(importId: string, ownerId: number, request: Request, credentials: Credentials, selection: unknown, passphrase: string) {
    const selected = settingsBackupRestoreSelectionSchema.assert(structuredClone(selection));
    if (typeof passphrase !== 'string' || passphrase.length < 8 || passphrase.length > 1024 || !passphrase.trim()) throw fail();
    const summary = await this.imports.confirmSelection(importId, ownerId, request, credentials, selected);
    if (this.closing || this.active || this.reserved || backupMaintenanceActive()) throw fail();
    const release = this.hold();
    try {
      if (this.closing || this.active || this.reserved || backupMaintenanceActive()) throw fail();
      const transaction = await SettingsBackupTransaction.reserve({
        dataDir: this.dataDir(),
        ownerId,
        importId,
        reviewId: summary.reviewId,
        archiveSha256: summary.archiveSha256,
      });
      this.reserved = transaction.state.id;
      return { job: this.public(transaction), start: () => this.start(transaction, request, credentials, selected, passphrase) };
    } finally {
      release();
    }
  }
  private start(transaction: SettingsBackupTransaction, request: Request, credentials: Credentials, selection: unknown, passphrase: string) {
    if (this.closing || this.active || this.reserved !== transaction.state.id) return;
    this.reserved = null;
    const active = { id: transaction.state.id, abort: new AbortController(), done: Promise.resolve() };
    this.active = active;
    active.done = this.run(transaction, request, credentials, selection, passphrase, active.abort.signal).finally(() => {
      if (this.active === active) this.active = undefined;
    });
  }
  private async restoreRuntime(transaction: SettingsBackupTransaction) {
    const bytes = await transaction.runtimeBefore();
    if (!bytes) return;
    try {
      await this.config.adoptRestoredUserSettingsRuntime(JSON.parse(bytes.toString('utf8')));
    } finally {
      bytes.fill(0);
    }
  }
  private async undo(transaction: SettingsBackupTransaction, notes?: string[]) {
    await transaction.rollback(AbortSignal.timeout(15 * 60_000), () => this.restoreRuntime(transaction), notes);
  }
  private async run(
    initial: SettingsBackupTransaction,
    request: Request,
    credentials: Credentials,
    selection: unknown,
    passphrase: string,
    abort: AbortSignal,
  ) {
    const signal = AbortSignal.any([abort, AbortSignal.timeout(60 * 60_000)]);
    let transaction = initial;
    let lease: (() => void) | undefined;
    let disk: (() => void) | undefined;
    let maintenance: (() => void) | undefined;
    let staging: string | undefined;
    let stagingSeal: Awaited<ReturnType<typeof fs.stat>> | undefined;
    try {
      lease = this.hold();
      const current = await SettingsBackupTransaction.active(this.dataDir());
      if (!current || current.state.id !== initial.state.id || current.state.phase !== 'preparing') throw fail();
      transaction = current;
      await this.imports.withSelection(initial.state.importId, initial.state.ownerId, request, credentials, selection, async (value, recheck) => {
        signal.throwIfAborted();
        disk = acquireBackupDisk();
        staging = path.join(this.store(), `inputs-${randomUUID()}`);
        await fs.mkdir(staging, { mode: 0o700 });
        stagingSeal = await fs.lstat(staging);
        const prepared = await this.incoming(value, passphrase, staging, signal);
        maintenance = await acquireBackupMaintenance(signal);
        setSettingsRestoreRecoveryRequired(true);
        const { files, notes } = await this.files(initial.state.ownerId, value, prepared.assets);
        const runtime = prepared.server ? runtimeUserSettingsSchema.assert(structuredClone(this.config.get('userSettings'))) : null;
        const runtimeAfter =
          runtime && prepared.server
            ? runtimeUserSettingsSchema.assert({
                ...runtime,
                ...prepared.server,
                experimental: {
                  ...runtime.experimental,
                  ...(prepared.server.experimental_insecureCookie === undefined
                    ? {}
                    : { insecureCookie: prepared.server.experimental_insecureCookie }),
                },
              })
            : null;
        const before = runtime ? Buffer.from(JSON.stringify(runtime)) : undefined;
        try {
          await transaction.prepare(files, signal, before, notes);
        } finally {
          before?.fill(0);
          for (const file of files) file.data?.fill(0);
        }
        await recheck();
        signal.throwIfAborted();
        await transaction.applyFiles(signal);
        if (runtimeAfter) await this.config.adoptRestoredUserSettingsRuntime(runtimeAfter);
        await transaction.complete();
      });
      setSettingsRestoreRecoveryRequired(false);
    } catch (error) {
      const reason = error instanceof PresetProblem ? (error.message.match(/.{1,400}(?:\s|$)/g) ?? []) : [];
      try {
        if (!lease) throw fail();
        const current = await SettingsBackupTransaction.active(this.dataDir());
        if (!current || current.state.id !== initial.state.id) throw fail();
        transaction = current;
        if (!finished(transaction.state.phase))
          await this.undo(
            transaction,
            reason.map((note) => note.trim()),
          );
        setSettingsRestoreRecoveryRequired(false);
      } catch {
        setSettingsRestoreRecoveryRequired(true);
      }
    } finally {
      if (staging && stagingSeal) {
        const current = await fs.lstat(staging).catch(() => undefined);
        if (
          current?.isDirectory() &&
          !current.isSymbolicLink() &&
          current.dev === stagingSeal.dev &&
          current.ino === stagingSeal.ino &&
          current.uid === stagingSeal.uid &&
          current.mode === stagingSeal.mode
        ) {
          await fs.rmdir(staging).catch(() => undefined);
        }
      }
      maintenance?.();
      disk?.();
      lease?.();
      notifyClientStatusChanged();
    }
  }
  private async incoming(value: Selected, passphrase: string, staging: string, signal: AbortSignal) {
    const assets: Assets = new Map();
    let server: Record<string, unknown> | undefined;
    for (const item of value.parts) {
      if (item.part.kind === 'settings') server = item.payload?.server;
      else if (item.part.kind === 'wallpapers' || item.part.kind === 'themes' || item.part.kind === 'sounds' || item.part.kind === 'widgets') {
        assets.set(item.part.kind, await readSettingsAssetPart({ ...item.part, kind: item.part.kind, directory: staging, passphrase, signal }));
      }
    }
    return { assets, server };
  }
  private async files(ownerId: number, value: Selected, assets: Assets) {
    const files: { relative: string; data: Buffer | null }[] = [];
    const notes: string[] = [];
    const patches: Partial<Record<SettingsPreferenceSection, unknown>> = {};
    const extras: Record<string, unknown> = {};
    for (const item of value.parts) {
      const kind = item.part.kind;
      if (kind === 'settings' || kind === 'dashboard') {
        if (!item.payload) throw fail();
        patches[kind] = item.payload.desktop;
        if (kind === 'settings') {
          const filename = path.join(this.dataDir(), 'state', 'settings.json');
          const { bytes } = await readPrivateFile(filename, { maximum: 1048576, forbidden: 0o022, fail });
          const partial = settingsSchema.partial().onDeepUndeclaredKey('reject');
          const previous = partial.assert(JSON.parse(bytes.toString()));
          files.push({ relative: 'settings.json', data: encode(partial.assert({ ...previous, ...item.payload.server })) });
        }
      } else if (kind === 'wallpapers') {
        const payload = assets.get(kind);
        if (!payload) throw fail();
        patches[kind] = payload.desktop;
        files.push(
          { relative: `wallpapers/${ownerId}.image`, data: payload.assets[0]?.data ?? null },
          { relative: `wallpapers/${ownerId}.image.saved`, data: null },
        );
      } else if (kind === 'themes') {
        const payload = assets.get(kind);
        if (!payload) throw fail();
        if ('themeProblem' in payload) {
          notes.push(payload.themeProblem);
          continue;
        }
        patches[kind] = payload.desktop;
        Object.assign(extras, extrasOf('themes', payload.extras ?? {}));
        const themes = await importThemes(this.themes, ownerId, 'state' in payload ? payload : undefined);
        files.push(...themes.files);
        notes.push(...themes.notes);
      } else if (kind === 'sounds') {
        const payload = assets.get(kind);
        if (!payload) throw fail();
        const sounds = await importSounds(this.sounds, ownerId, 'sounds' in payload ? { state: payload.sounds, assets: payload.assets } : undefined);
        files.push(...sounds.files);
        notes.push(...sounds.notes);
      } else if (kind === 'widgets') {
        const payload = assets.get(kind);
        if (!payload) throw fail();
        const saved = 'widgets' in payload ? { state: payload.widgets, assets: payload.assets } : undefined;
        const widgets = await importWidgets({ library: this.widgetLibrary, places: this.widgetPlaces }, ownerId, saved);
        files.push(...widgets.files);
        notes.push(...widgets.notes);
        Object.assign(extras, extrasOf('dashboard', widgets.desktop));
      }
    }
    if (Object.keys(patches).length) {
      for (const kind of ['dashboard', 'themes'] as const) if (patches[kind]) patches[kind] = withExtras(patches[kind], extrasOf(kind, extras));
      files.push(...(await this.desktop.filesOf(ownerId, mergeSettingsPreferences(await this.desktop.backupSnapshot(ownerId), patches))));
    }
    return { files, notes: notes.slice(0, 30) };
  }
  async rollback(id: string, ownerId: number, request: Request, credentials: Credentials) {
    const actor = await this.auth.operatorActionContext(request);
    if (actor.userId !== ownerId) throw fail();
    await this.auth.verifySensitiveAction(ownerId, credentials.password, credentials.totpCode);
    const currentActor = await this.auth.operatorActionContext(request);
    if (
      actor.userId !== currentActor.userId ||
      actor.sessionBinding !== currentActor.sessionBinding ||
      actor.securityBinding !== currentActor.securityBinding
    )
      throw fail();
    this.reserved = this.reserved === id ? null : this.reserved;
    if (this.active?.id === id) {
      this.active.abort.abort();
      await this.active.done;
    }
    if (this.active || this.reserved) throw fail();
    const lease = this.hold();
    let disk: (() => void) | undefined;
    let maintenance: (() => void) | undefined;
    try {
      const transaction = await SettingsBackupTransaction.active(this.dataDir());
      if (!transaction || transaction.state.id !== id || transaction.state.ownerId !== ownerId) throw fail();
      if (!finished(transaction.state.phase)) {
        disk = acquireBackupDisk();
        maintenance = await acquireBackupMaintenance(AbortSignal.timeout(30_000));
        setSettingsRestoreRecoveryRequired(true);
        await this.undo(transaction);
        setSettingsRestoreRecoveryRequired(false);
      }
      return this.public(transaction);
    } finally {
      maintenance?.();
      disk?.();
      lease();
      notifyClientStatusChanged();
    }
  }
  async onModuleDestroy() {
    this.closing = true;
    this.reserved = null;
    this.active?.abort.abort();
    await this.active?.done;
  }
}
