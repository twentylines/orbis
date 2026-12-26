import { requirePrivateDirectory, isMissing } from '@/common/read-private-file';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ConflictException, Injectable } from '@nestjs/common';
import { settingsBackupSelectionSchema } from '@runtipi/common/schemas/settings-backup';
import { settingsSchema } from '@/app.dto';
import { ConfigurationService } from '@/core/config/configuration.service';
import { acquireBackupDisk } from '@/common/backup-disk';
import { acquireBackupMaintenance, enterBackupMutation } from '@/common/backup-maintenance';
import { DesktopPreferencesService } from '../desktop-preferences/desktop-preferences.service';
import { extrasOf, withoutExtras } from '../desktop-preferences/desktop-preferences-extras';
import { DesktopWallpaperService } from '../desktop-preferences/desktop-wallpaper.service';
import { exportThemes } from '../themes/theme-export';
import { exportSounds } from '../themes/sounds-export';
import { ThemeSoundsService } from '../themes/theme-sounds.service';
import { hasDrafts } from '../themes/theme-drafts.service';
import { ThemeStoreService } from '../themes/theme-store.service';
import { exportWidgets } from '../widgets/widget-export';
import { WidgetLibraryService } from '../widgets/widget-library.service';
import { WidgetPlacesService } from '../widgets/widget-places.service';
import { writeSettingsAssetPart, readSettingsAssetPart } from './settings-backup-assets';
import { exportSettingsBundle } from './settings-backup-format';
import { writeSettingsJsonPart } from './settings-backup-json-parts';
import { splitSettingsPreferences } from './settings-backup-preferences';
import { openSettingsBackupReview, type SettingsBundlePart, type SettingsBundleInspection } from './settings-backup-review';

type SourceOptions = {
  ownerId: number;
  selection: unknown;
  passphrase: string;
  directory: string;
  destination: string;
  signal: AbortSignal;
  recheck: () => Promise<void>;
  progress?: (value: SettingsBackupSourceProgress) => void;
  /** Told what could not be put into the backup. */
  leftOut?: (notes: string[]) => void;
};
export type SettingsBackupSourceProgress = {
  stage: 'preparing' | 'encrypting' | 'packaging' | 'verifying' | 'complete';
  completedBytes: number;
  totalBytes: number | null;
};
const fail = () => new ConflictException('The backup could not be prepared or verified. Your settings and apps were kept.');
const privateDirectory = (directory: string) => requirePrivateDirectory(directory, fail);
const removeOwnedDirectory = async (directory: string, owned: Awaited<ReturnType<typeof fs.stat>>) => {
  const current = await privateDirectory(directory);
  if (current.dev !== owned.dev || current.ino !== owned.ino) throw fail();
  await fs.rm(directory, { recursive: true });
};

/** Builds a portable export. The calling job service owns its durable job, destination and download authorization. */
@Injectable()
export class SettingsBackupSourceService {
  constructor(
    private readonly config: ConfigurationService,
    private readonly desktop: DesktopPreferencesService,
    private readonly wallpaper: DesktopWallpaperService,
    private readonly themes: ThemeStoreService,
    private readonly sounds: ThemeSoundsService,
    private readonly widgetLibrary: WidgetLibraryService,
    private readonly widgetPlaces: WidgetPlacesService,
  ) {}

  inspectors(passphrase: string, directory: string) {
    const assets = async (part: SettingsBundlePart, signal: AbortSignal): Promise<SettingsBundleInspection> => {
      if (part.kind !== 'wallpapers' && part.kind !== 'themes' && part.kind !== 'sounds' && part.kind !== 'widgets') throw fail();
      const value = await readSettingsAssetPart({ ...part, kind: part.kind, passphrase, directory, signal });
      if ('sounds' in value) return { items: Object.keys(value.sounds.sounds).length };
      if ('widgets' in value) return { items: value.widgets.items };
      const things = 'state' in value ? value.state.themes.length : value.assets.length;
      return { items: Object.keys(value.desktop).length + things };
    };
    return { wallpapers: assets, themes: assets, sounds: assets, widgets: assets };
  }

  async write(options: SourceOptions) {
    const selection = settingsBackupSelectionSchema.assert(structuredClone(options.selection));
    if (typeof options.passphrase !== 'string' || options.passphrase.length < 8 || !options.passphrase.trim() || options.passphrase.length > 1024)
      throw fail();
    options.signal.throwIfAborted();
    const recheck = async () => {
      options.signal.throwIfAborted();
      await options.recheck();
    };
    await recheck();
    await privateDirectory(options.directory);
    if (
      !path.isAbsolute(options.destination) ||
      path.resolve(options.destination) !== options.destination ||
      path.dirname(options.destination) !== options.directory
    )
      throw fail();
    await fs.lstat(options.destination).then(
      () => {
        throw fail();
      },
      (error: NodeJS.ErrnoException) => {
        if (!isMissing(error)) throw error;
      },
    );
    const disk = acquireBackupDisk();
    const work = path.join(options.directory, `.settings-source-${randomUUID()}`);
    let owned: Awaited<ReturnType<typeof fs.stat>> | undefined;
    let release: (() => void) | null = null;
    const progress = (stage: SettingsBackupSourceProgress['stage'], completedBytes = 0, totalBytes: number | null = null) =>
      options.progress?.({ stage, completedBytes, totalBytes });
    try {
      await fs.mkdir(work, { mode: 0o700 });
      owned = await privateDirectory(work);
      progress('preparing');
      const parts: Parameters<typeof exportSettingsBundle>[0]['parts'] = [];
      if (selection.settings || selection.dashboard || selection.wallpapers || selection.themes) {
        release = await acquireBackupMaintenance(options.signal);
        await recheck();
        const { known, found } = withoutExtras(await this.desktop.backupSnapshot(options.ownerId));
        const preferences = splitSettingsPreferences(known);
        for (const kind of ['settings', 'dashboard'] as const) {
          if (!selection[kind]) continue;
          progress('encrypting');
          let server: Record<string, unknown> | undefined;
          if (kind === 'settings') {
            const settings = this.config.get('userSettings');
            server = Object.fromEntries(
              Object.entries({ ...settings, experimental_insecureCookie: settings.experimental?.insecureCookie }).filter(
                ([key, value]) => value !== undefined && key !== 'themeBase' && key !== 'themeColor' && settingsSchema.keyof().allows(key),
              ),
            );
          }
          parts.push(
            await writeSettingsJsonPart({
              kind,
              value: { version: 1, desktop: preferences[kind], ...(kind === 'settings' ? { server } : {}) },
              destination: path.join(work, `${kind}.orbis`),
              passphrase: options.passphrase,
              signal: options.signal,
            }),
          );
        }
        const stores = { library: this.widgetLibrary, places: this.widgetPlaces };
        const widgets = selection.dashboard ? await exportWidgets(stores, options.ownerId, extrasOf('dashboard', found)) : null;
        // Without widgets the backup keeps the form that earlier releases can read.
        if (widgets)
          parts.push(
            await writeSettingsAssetPart({
              kind: 'widgets',
              desktop: {},
              ...widgets,
              destination: path.join(work, 'widgets.orbis'),
              passphrase: options.passphrase,
              signal: options.signal,
              progress: (done, total) => progress('encrypting', done, total),
            }),
          );
        if (selection.wallpapers) {
          const selected = preferences.wallpapers.appearance?.wallpaperImage;
          const asset = selected ? await this.wallpaper.read(options.ownerId, selected) : null;
          parts.push(
            await writeSettingsAssetPart({
              kind: 'wallpapers',
              desktop: preferences.wallpapers,
              assets: asset ? [{ id: asset.hash, data: asset.data }] : [],
              destination: path.join(work, 'wallpapers.orbis'),
              passphrase: options.passphrase,
              signal: options.signal,
              progress: (done, total) => progress('encrypting', done, total),
            }),
          );
        }
        if (selection.themes) {
          const { left, saved, notes } = await exportThemes(this.themes, options.ownerId);
          if (notes.length) options.leftOut?.(notes);
          if (await hasDrafts(this.config.get('directories').dataDir))
            options.leftOut?.(['Theme drafts are not in this backup. Install or download them to keep them.']);
          if (!left)
            parts.push(
              await writeSettingsAssetPart({
                kind: 'themes',
                desktop: preferences.themes,
                assets: saved?.assets ?? [],
                state: saved?.state,
                extras: extrasOf('themes', found),
                destination: path.join(work, 'themes.orbis'),
                passphrase: options.passphrase,
                signal: options.signal,
                progress: (done, total) => progress('encrypting', done, total),
              }),
            );
        }
        const sounds = selection.themes ? await exportSounds(this.sounds, options.ownerId) : null;
        if (sounds?.notes.length) options.leftOut?.(sounds.notes);
        // Without own sounds the backup keeps the form that earlier releases can read.
        if (sounds?.saved)
          parts.push(
            await writeSettingsAssetPart({
              kind: 'sounds',
              desktop: {},
              ...sounds.saved,
              destination: path.join(work, 'sounds.orbis'),
              passphrase: options.passphrase,
              signal: options.signal,
              progress: (done, total) => progress('encrypting', done, total),
            }),
          );
        if (!parts.length) throw fail();
        release?.();
        release = null;
      }
      release = enterBackupMutation();
      if (!release) throw fail();
      await recheck();
      progress('packaging');
      const result = await exportSettingsBundle({
        directory: path.join(work, 'package'),
        destination: options.destination,
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        orbisVersion: process.env.ORBIS_VERSION ?? 'development',
        passphrase: options.passphrase,
        parts,
        signal: options.signal,
        progress: (done) =>
          progress(
            'packaging',
            done,
            parts.reduce((sum, part) => sum + part.bytes, 0),
          ),
      });
      progress('verifying');
      const review = await openSettingsBackupReview({
        source: options.destination,
        directory: path.join(work, 'review'),
        passphrase: options.passphrase,
        signal: options.signal,
        inspect: this.inspectors(options.passphrase, work),
      });
      try {
        await recheck();
        if (review.summary.archiveSha256 !== result.sha256) throw fail();
        progress('complete', result.bytes, result.bytes);
        return { ...result, verifiedContents: review.summary.contents, selection: structuredClone(selection) };
      } finally {
        await review.dispose();
      }
    } finally {
      release?.();
      try {
        if (owned) await removeOwnedDirectory(work, owned);
      } finally {
        disk();
      }
    }
  }
}
