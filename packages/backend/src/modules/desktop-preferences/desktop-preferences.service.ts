import { KeyedQueue } from '@/common/keyed-queue';
import { readPrivateFile, isMissing, absent } from '@/common/read-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { BadRequestException, ConflictException, Injectable, type MessageEvent } from '@nestjs/common';
import { filter, map, Subject } from 'rxjs';
import { type } from 'arktype';
import fs from 'node:fs/promises';
import path from 'node:path';
import { desktopPreferencesSchema } from './desktop-preferences.dto';
import { defaultAppLaunch, defaultDesktopAppearance, normaliseDesktopAppearance } from '@runtipi/common/schemas';
import { ResetState } from '../system-reset/reset-state';
import { patchSelectedPreferences, selectedPreferences, UnsupportedDesktopPreferencesError } from './desktop-preferences-sync';
import { notifyClientStatusChanged } from '@/common/restoration-status';
import type { OwnColours } from '@runtipi/common/schemas/colour-presets';
import { sameJson } from '@/common/values';
import { type EarlierLook, readLooks, writeLooks } from './look-file';
import { record, unsplashLibrarySchema } from './desktop-unsplash-state';
import { writePrivateFile } from '@/common/write-private-file';

export type DesktopPreferences = typeof desktopPreferencesSchema.infer;
export const DEFAULT_DESKTOP_PREFERENCES: DesktopPreferences & { workspace: NonNullable<DesktopPreferences['workspace']> } = {
  serverName: 'Server',
  preset: 'frost',
  mode: 'dark',
  density: 'comfortable',
  wallpaper: 'sandstone',
  wallpaperMode: 'theme',
  wallpaperPreset: null,
  windows: {},
  appLaunch: defaultAppLaunch,
  showLogicalProcessors: true,
  showStoreRecommendations: true,
  hiddenStoreRecommendationCategories: [],
  appearance: normaliseDesktopAppearance(),
  workspace: {
    order: ['applications', 'activity', 'storage', 'attention'],
    hidden: [],
    wide: ['applications'],
    pinnedApps: [],
    showAllApps: false,
  },
};

@Injectable()
export class DesktopPreferencesService {
  private readonly changes = new Subject<number>();
  private readonly writes = new KeyedQueue<number>();
  constructor(private readonly config: ConfigurationService) {}

  changesFor(userId: number) {
    return this.changes.pipe(
      filter((changedUser) => changedUser === userId),
      map((): MessageEvent => ({ data: { changed: true } })),
    );
  }

  private onboardingFile(userId: number) {
    const { dataDir } = this.config.get('directories');
    return path.join(dataDir, 'state', 'onboarding', `${userId}.json`);
  }

  private async migratedFromRuntipi() {
    const file = path.join(this.config.get('directories').dataDir, '.orbis-onboarding-origin.json');
    try {
      const { bytes } = await readPrivateFile(file, { maximum: 128, forbidden: 0o022, foreign: true });
      const value: unknown = JSON.parse(bytes.toString());
      return (
        typeof value === 'object' &&
        value !== null &&
        Object.keys(value).length === 2 &&
        'version' in value &&
        value.version === 1 &&
        'source' in value &&
        value.source === 'runtipi'
      );
    } catch {
      return false;
    }
  }

  async onboarding(userId: number) {
    const reset = await new ResetState(this.config.get('directories').dataDir).read();
    const generation = reset?.phase === 'complete' ? { generation: reset.id } : {};
    try {
      const value: unknown = JSON.parse(await fs.readFile(this.onboardingFile(userId), 'utf8'));
      return { complete: typeof value === 'object' && value !== null && 'version' in value && value.version === 1, ...generation };
    } catch (error) {
      if (isMissing(error) || error instanceof SyntaxError)
        return { complete: false, ...generation, ...((await this.migratedFromRuntipi()) ? { entry: 'runtipi' as const } : {}) };
      throw error;
    }
  }

  private async assertClientGeneration(generation: string | null | undefined) {
    if (generation === undefined) return;
    const reset = await new ResetState(this.config.get('directories').dataDir).read();
    if (
      (reset && reset.phase !== 'complete') ||
      (reset?.phase === 'complete' && generation !== reset.id) ||
      (!reset && generation !== null && generation !== 'none')
    )
      throw new ConflictException('Orbis was reset. Reload your settings before saving.');
  }

  async completeOnboarding(userId: number, generation?: string | null) {
    return this.writes.run(userId, async () => {
      await this.assertClientGeneration(generation);
      await this.writeState(this.onboardingFile(userId), { version: 1 });
      this.changes.next(userId);
      notifyClientStatusChanged();
      return { complete: true };
    });
  }

  private fileFor(userId: number) {
    const { dataDir } = this.config.get('directories');
    return path.join(dataDir, 'state', 'desktop', `${userId}.json`);
  }

  private async readStored(userId: number): Promise<unknown> {
    return JSON.parse((await fs.readFile(this.fileFor(userId), 'utf8').catch(absent)) ?? 'null');
  }

  private clientPreferences(parsed: unknown): DesktopPreferences {
    const value = record(parsed);
    const appearance = record(value?.appearance);
    const supported = appearance
      ? { ...value, appearance: Object.fromEntries(Object.entries(appearance).filter(([key]) => Object.hasOwn(defaultDesktopAppearance, key))) }
      : parsed;
    const result = desktopPreferencesSchema(supported);
    if (result instanceof type.errors) return DEFAULT_DESKTOP_PREFERENCES;
    const currentAppearance = normaliseDesktopAppearance(result.appearance);
    if (currentAppearance.wallpaperUnsplash) {
      const library = unsplashLibrarySchema(value?.unsplashLibrary);
      if (library instanceof type.errors || !library.photos.some(({ id }) => id === currentAppearance.wallpaperUnsplash)) {
        currentAppearance.wallpaperUnsplash = null;
      }
    }
    return {
      ...DEFAULT_DESKTOP_PREFERENCES,
      ...result,
      wallpaperMode: result.wallpaperMode ?? (result.wallpaperPreset || result.appearance?.wallpaperImage ? 'custom' : 'theme'),
      mode: result.mode ?? (result.preset === 'graphite' ? 'dark' : 'system'),
      workspace: { ...DEFAULT_DESKTOP_PREFERENCES.workspace, ...result.workspace },
      appearance: currentAppearance,
    };
  }

  private withColours(preferences: DesktopPreferences, colours: OwnColours): DesktopPreferences {
    const { colours: _sent, ...rest } = preferences;
    return colours.presets.length ? { ...rest, colours } : rest;
  }

  private get dataDir() {
    return this.config.get('directories').dataDir;
  }

  async read(userId: number): Promise<DesktopPreferences> {
    const { colours } = await readLooks(this.dataDir, userId);
    return this.withColours(this.clientPreferences(await this.readStored(userId)), colours);
  }

  /** Looks the assistant can put back, the last one at the end. */
  async earlierLooks(userId: number): Promise<EarlierLook[]> {
    return (await readLooks(this.dataDir, userId)).earlier;
  }

  async changeEarlierLooks(userId: number, change: (looks: EarlierLook[]) => EarlierLook[]) {
    await this.writes.run(userId, async () => {
      const looks = await readLooks(this.dataDir, userId);
      await writeLooks(this.dataDir, userId, { ...looks, earlier: change(looks.earlier) });
    });
  }

  async clientSnapshot(userId: number) {
    return this.writes.run(userId, async () => {
      const reset = await new ResetState(this.config.get('directories').dataDir).read();
      if (reset && reset.phase !== 'complete') throw new ConflictException('Wait for Orbis to finish resetting before loading preferences.');
      return { preferences: await this.read(userId), generation: reset?.id ?? null };
    });
  }

  async write(userId: number, preferences: DesktopPreferences, generation?: string | null, expectedSelection?: string): Promise<DesktopPreferences> {
    return this.writes.run(userId, async () => {
      await this.assertClientGeneration(generation);
      return this.writePreferences(userId, preferences, generation !== undefined, expectedSelection);
    });
  }

  async updateSelected(userId: number, update: (current: DesktopPreferences) => DesktopPreferences): Promise<DesktopPreferences> {
    return this.writes.run(userId, async () => {
      const raw = await this.readSelectedRaw(userId);
      const current = selectedPreferences(raw, DEFAULT_DESKTOP_PREFERENCES);
      const output = patchSelectedPreferences(raw, current, update(current));
      if (output !== raw) {
        await this.writeRawState(this.fileFor(userId), output);
        this.changes.next(userId);
      }
      return selectedPreferences(output, DEFAULT_DESKTOP_PREFERENCES);
    });
  }

  async readSelected(userId: number): Promise<DesktopPreferences> {
    return selectedPreferences(await this.readSelectedRaw(userId), DEFAULT_DESKTOP_PREFERENCES);
  }

  backupSnapshot(userId: number): Promise<DesktopPreferences> {
    return this.writes.run(userId, async () => {
      const raw: unknown = JSON.parse(await this.readSelectedRaw(userId));
      const stored = record(raw);
      const { unsplashLibrary: _serverOnlyLibrary, ...portable } = stored ?? {};
      const value = desktopPreferencesSchema.onDeepUndeclaredKey('reject').assert(stored ? portable : raw);
      return {
        ...DEFAULT_DESKTOP_PREFERENCES,
        ...value,
        wallpaperMode: value.wallpaperMode ?? (value.wallpaperPreset || value.appearance?.wallpaperImage ? 'custom' : 'theme'),
        mode: value.mode ?? (value.preset === 'graphite' ? 'dark' : 'system'),
        workspace: { ...DEFAULT_DESKTOP_PREFERENCES.workspace, ...value.workspace },
        appearance: normaliseDesktopAppearance(value.appearance),
      };
    });
  }

  private async readSelectedRaw(userId: number) {
    try {
      const fail = () => new UnsupportedDesktopPreferencesError();
      return (await readPrivateFile(this.fileFor(userId), { maximum: 1024 * 1024, fail })).bytes.toString();
    } catch (error) {
      if (isMissing(error)) return `${JSON.stringify(DEFAULT_DESKTOP_PREFERENCES)}\n`;
      throw error;
    }
  }

  private async writePreferences(
    userId: number,
    preferences: DesktopPreferences,
    clientWrite: boolean,
    expectedSelection?: string,
  ): Promise<DesktopPreferences> {
    const file = this.fileFor(userId);
    const stored = await this.readStored(userId);
    const library = record(stored)?.unsplashLibrary;
    const previous = this.clientPreferences(stored);
    const looks = await readLooks(this.dataDir, userId);
    const { colours: sentColours, ...sent } = preferences;
    const colours = sentColours ?? looks.colours;
    const showLogicalProcessors = preferences.showLogicalProcessors ?? previous.showLogicalProcessors ?? true;
    const powerControl = preferences.powerControl ?? previous.powerControl;
    const previousSelection = previous.appearance?.wallpaperUnsplash ?? null;
    const requestedSelection = preferences.appearance?.wallpaperUnsplash;
    if (requestedSelection && requestedSelection !== previousSelection) {
      throw new BadRequestException('Choose an Unsplash wallpaper using the wallpaper picker.');
    }
    if (
      clientWrite &&
      requestedSelection === null &&
      (previousSelection !== null || expectedSelection !== undefined) &&
      expectedSelection !== (previousSelection ?? 'none')
    ) {
      throw new ConflictException('The selected wallpaper changed. Reload the selection and try again.');
    }
    const value = {
      ...DEFAULT_DESKTOP_PREFERENCES,
      ...sent,
      showLogicalProcessors,
      ...(powerControl && { powerControl }),
      wallpaperMode: preferences.wallpaperMode ?? (preferences.wallpaperPreset || preferences.appearance?.wallpaperImage ? 'custom' : 'theme'),
      mode: preferences.mode ?? (preferences.preset === 'graphite' ? 'dark' : 'system'),
      workspace: { ...DEFAULT_DESKTOP_PREFERENCES.workspace, ...preferences.workspace },
      appearance: normaliseDesktopAppearance(preferences.appearance),
    };
    value.appearance.wallpaperUnsplash = requestedSelection === null ? null : previousSelection;
    if (!sameJson(colours, looks.colours)) await writeLooks(this.dataDir, userId, { ...looks, colours });
    await this.writeState(file, library === undefined ? value : { ...value, unsplashLibrary: library });
    this.changes.next(userId);
    return this.withColours(value, colours);
  }

  private async writeState(file: string, value: unknown) {
    return this.writeRawState(file, `${JSON.stringify(value)}\n`);
  }

  private async writeRawState(file: string, raw: string) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writePrivateFile(file, raw);
  }
}
