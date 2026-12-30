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
import { noOwnColours } from '@runtipi/common/schemas/colour-presets';
import { ResetState } from '../system-reset/reset-state';
import { patchSelectedPreferences, selectedPreferences, UnsupportedDesktopPreferencesError } from './desktop-preferences-sync';
import { notifyClientStatusChanged } from '@/common/restoration-status';
import { record, unsplashLibrarySchema } from './desktop-unsplash-state';
import { writePrivateFile } from '@/common/write-private-file';
import { requireRevision, revisionOf } from '@/common/revision';
import { holdsExtras, joinExtras, readExtras, splitExtras } from './desktop-preferences-extras';
import { withFields } from './desktop-preferences-fields';

export type DesktopPreferences = typeof desktopPreferencesSchema.infer;
/** What a client says about its change. Without any of it, everything that was sent counts, as older clients expect. */
export type ClientWrite = {
  generation: string | null;
  expectedSelection?: string;
  /** The names of what changed. The rest stays as it is saved. */
  fields?: string;
  /** The revision of the preferences the change was made from. */
  loaded?: string;
  /** The same for the workspace alone. */
  workspace?: string;
  /** The same for the preset and the own presets. */
  colours?: string;
  /** Everything is meant to start over, also what the sender does not know. */
  reset?: boolean;
};
export const coloursRevision = ({ preset, colours = noOwnColours }: DesktopPreferences) => revisionOf({ preset, colours });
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

function clientPreferences(parsed: unknown): DesktopPreferences {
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

/** The files of one account as a backup holds them. */
export const arrangedPreferences = (desktop: unknown, extras: unknown) =>
  record(desktop) ? clientPreferences(joinExtras(desktop, readExtras(JSON.stringify(extras) ?? undefined, null))) : null;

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

  private extrasFileFor(userId: number) {
    const { dataDir } = this.config.get('directories');
    return path.join(dataDir, 'state', 'desktop-extras', `${userId}.json`);
  }

  private async extras(userId: number) {
    const text = (await fs.readFile(this.extrasFileFor(userId), 'utf8').catch(absent)) ?? undefined;
    const reset = await new ResetState(this.config.get('directories').dataDir).read();
    return { text, saved: readExtras(text, reset?.id ?? null) };
  }

  private async readStored(userId: number): Promise<unknown> {
    const stored: unknown = JSON.parse((await fs.readFile(this.fileFor(userId), 'utf8').catch(absent)) ?? 'null');
    return joinExtras(stored, (await this.extras(userId)).saved);
  }

  private async divided(userId: number, value: object) {
    const { text, saved } = await this.extras(userId);
    const { known, stored } = splitExtras(value, saved);
    const extras = `${JSON.stringify(stored)}\n`;
    const changed = extras !== text && (text !== undefined || Object.keys(stored.values).length > 0);
    return { known: `${JSON.stringify(known)}\n`, extras: changed ? extras : null, before: text };
  }

  /** The files that hold these preferences. A settings restore writes them itself. */
  async filesOf(userId: number, value: DesktopPreferences) {
    const { known, extras } = await this.divided(userId, value);
    return [
      { relative: `desktop/${userId}.json`, data: Buffer.from(known) },
      ...(extras === null ? [] : [{ relative: `desktop-extras/${userId}.json`, data: Buffer.from(extras) }]),
    ];
  }

  private async save(userId: number, value: object) {
    const { known, extras, before } = await this.divided(userId, value);
    const file = this.extrasFileFor(userId);
    if (extras !== null) await this.writeRawState(file, extras);
    try {
      await this.writeRawState(this.fileFor(userId), known);
    } catch (error) {
      if (extras !== null) await (before === undefined ? fs.rm(file, { force: true }) : this.writeRawState(file, before)).catch(() => undefined);
      throw error;
    }
  }

  /** Builds between two releases kept everything in one file. The published build cannot make a settings backup of that. */
  private async separate(userId: number) {
    const text = (await fs.readFile(this.fileFor(userId), 'utf8').catch(absent)) ?? 'null';
    if (!holdsExtras(JSON.parse(text))) return;
    const stored = record(await this.readStored(userId));
    if (stored) await this.save(userId, stored);
  }

  async read(userId: number): Promise<DesktopPreferences> {
    return clientPreferences(await this.readStored(userId));
  }

  async clientSnapshot(userId: number) {
    return this.writes.run(userId, async () => {
      const reset = await new ResetState(this.config.get('directories').dataDir).read();
      if (reset && reset.phase !== 'complete') throw new ConflictException('Wait for Orbis to finish resetting before loading preferences.');
      await this.separate(userId).catch(() => undefined);
      return { preferences: await this.read(userId), generation: reset?.id ?? null };
    });
  }

  async write(userId: number, preferences: DesktopPreferences, client?: ClientWrite): Promise<DesktopPreferences> {
    return this.writes.run(userId, async () => {
      await this.assertClientGeneration(client?.generation);
      return this.writePreferences(userId, preferences, client);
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
      const raw: unknown = joinExtras(JSON.parse(await this.readSelectedRaw(userId)), (await this.extras(userId)).saved);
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

  private async writePreferences(userId: number, sent: DesktopPreferences, client?: ClientWrite): Promise<DesktopPreferences> {
    const stored = await this.readStored(userId);
    const library = record(stored)?.unsplashLibrary;
    const previous = clientPreferences(stored);
    requireRevision(client?.loaded, revisionOf(previous));
    requireRevision(client?.workspace, revisionOf(previous.workspace));
    requireRevision(client?.colours, coloursRevision(previous));
    const preferences = client?.fields === undefined ? sent : withFields(previous, sent, client.fields);
    const expectedSelection = client?.expectedSelection;
    const showLogicalProcessors = preferences.showLogicalProcessors ?? previous.showLogicalProcessors ?? true;
    const powerControl = preferences.powerControl ?? previous.powerControl;
    const { colours = previous.colours, weather = previous.weather, ...others } = preferences;
    const previousSelection = previous.appearance?.wallpaperUnsplash ?? null;
    const requestedSelection = preferences.appearance?.wallpaperUnsplash;
    if (requestedSelection && requestedSelection !== previousSelection) {
      throw new BadRequestException('Choose an Unsplash wallpaper using the wallpaper picker.');
    }
    if (
      client &&
      requestedSelection === null &&
      (previousSelection !== null || expectedSelection !== undefined) &&
      expectedSelection !== (previousSelection ?? 'none')
    ) {
      throw new ConflictException('The selected wallpaper changed. Reload the selection and try again.');
    }
    const whole = {
      ...DEFAULT_DESKTOP_PREFERENCES,
      ...others,
      ...(colours?.presets.length && { colours }),
      ...(weather && { weather }),
      showLogicalProcessors,
      ...(powerControl && { powerControl }),
      wallpaperMode: preferences.wallpaperMode ?? (preferences.wallpaperPreset || preferences.appearance?.wallpaperImage ? 'custom' : 'theme'),
      mode: preferences.mode ?? (preferences.preset === 'graphite' ? 'dark' : 'system'),
      workspace: { ...DEFAULT_DESKTOP_PREFERENCES.workspace, ...preferences.workspace },
      appearance: normaliseDesktopAppearance(preferences.appearance),
    };
    // A page of the published build sends everything it knows, and would delete the rest.
    const older = client && client.fields === undefined && !client.loaded && !client.reset;
    const value = older ? joinExtras(whole, splitExtras(previous, readExtras(undefined, null)).stored) : whole;
    value.appearance.wallpaperUnsplash = requestedSelection === null ? null : previousSelection;
    await this.save(userId, library === undefined ? value : { ...value, unsplashLibrary: library });
    this.changes.next(userId);
    return value;
  }

  private async writeState(file: string, value: unknown) {
    return this.writeRawState(file, `${JSON.stringify(value)}\n`);
  }

  private async writeRawState(file: string, raw: string) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writePrivateFile(file, raw);
  }
}
