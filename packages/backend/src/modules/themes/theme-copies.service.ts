import { KeyedQueue } from '@/common/keyed-queue';
import { readPrivateFile } from '@/common/read-private-file';
import { isRecord, sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { builtInPalettes } from '@runtipi/common/schemas/colour-palette';
import { type PaletteChange, readableChange } from '@runtipi/common/schemas/colour-presets';
import { decidedBy } from '@runtipi/common/schemas/theme/decides';
import type { ThemeManifest } from '@runtipi/common/schemas/theme/manifest';
import { type ThemePicture, themePictures } from '@runtipi/common/schemas/theme/pictures';
import {
  copyTheme,
  inBoth,
  isThemeCopy,
  nameOfCopy,
  type Palettes,
  recolourTheme,
  schemePictures,
  sourceOf,
  themePalettes,
  tintOf,
} from '@runtipi/common/schemas/theme/recolour';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readPackage, writePackage } from './theme-files';
import type { ListedTheme } from './theme-list';
import { repaintPng } from './theme-png';
import { filesUrl, type LoadedTheme, ThemeStoreService } from './theme-store.service';

type Texts = { json: string; css: string };
/** What the copy was before its colours were edited. `digests` are the packages made from it. */
type Original = Texts & { digests: string[] } & Brought;
/** What the theme it comes from has for other colours: wallpapers, and small pictures as they were before they were painted. */
type Brought = { wallpapers?: ThemePicture[]; pictures?: Record<string, string> };
const changed = () => new ConflictException('This theme changed meanwhile. Look at it again.');
const maximumOriginal = 4 * 1024 * 1024;
const maximumPicture = 64 * 1024;
const usual = builtInPalettes('graphite');
const modes = ['light', 'dark'] as const;

export type ThemeColours = {
  id: string;
  name: string;
  digest: string;
  /** Only a copy can be painted over. */
  isCopy: boolean;
  scheme: string | null;
  /** The modes that look different. */
  modes: ('light' | 'dark')[];
  /** Whether it has colours of its own. Without them the ones of the account show. */
  hasColours: boolean;
  palettes: Palettes;
  /** What "Use original colour" goes back to. */
  usual: Palettes;
  /** The wallpapers that can go with other colours, and the usual one. */
  wallpapers?: { own: string; all: (ThemePicture & { url?: string })[] };
};

/** Copies of installed themes with colours of their own. The theme they come from stays and can still be updated. */
@Injectable()
export class ThemeCopiesService {
  private readonly writes = new KeyedQueue();

  constructor(
    private readonly config: ConfigurationService,
    private readonly store: ThemeStoreService,
  ) {}

  private file(id: string) {
    return path.join(this.config.get('directories').dataDir, 'state', 'themes', 'copies', `${id}.json`);
  }

  private async installed(id: string) {
    const known = await this.store.installed();
    if (known.state === 'unknown') throw new ServiceUnavailableException(known.reason);
    const theme = known.themes.find((entry) => entry.id === id);
    if (!theme) throw new NotFoundException('This theme is not installed.');
    const loaded = await this.store.load(theme);
    if ('reason' in loaded) throw new ConflictException(`${theme.name} cannot be used. ${loaded.reason}`);
    return { theme, loaded, themes: known.themes };
  }
  private async files({ digest, name }: ListedTheme) {
    const files = await this.store
      .readPackageFile(digest)
      .then((bytes) => readPackage(bytes))
      .catch(() => {
        throw new ServiceUnavailableException(`The files of ${name} are damaged. Install it again.`);
      });
    const text = (file: string) => Buffer.from(files.get(file) ?? '').toString();
    return { files, texts: { json: text('theme.json'), css: text('theme.css') } };
  }

  /** Read from the theme it was made from, as long as that is installed and the copy has the same files. */
  private async brought(theme: ListedTheme, files: Map<string, Uint8Array>, texts: Texts): Promise<Brought> {
    const known = await this.store.installed();
    const source = known.state !== 'unknown' && known.themes.find(({ id }) => id === sourceOf(theme.id));
    const loaded = source && (await this.store.load(source));
    if (!loaded || 'reason' in loaded) return {};
    const { css } = (await this.files(source)).texts;
    const templates = [...files].flatMap(([name, bytes]) => (name.endsWith('.html') ? [Buffer.from(bytes).toString()] : []));
    const small = schemePictures({ css }, texts, templates).flatMap((name) => {
      const bytes = files.get(name);
      return bytes && bytes.length <= maximumPicture ? [[name, Buffer.from(bytes).toString('base64')] as const] : [];
    });
    return {
      wallpapers: themePictures(loaded.manifest).filter(({ wallpaper }) => files.has(wallpaper)),
      pictures: Object.fromEntries(small),
    };
  }

  /** Without a usable record the colours of now are the original ones. */
  private async original(theme: ListedTheme): Promise<Original> {
    const { files, texts } = await this.files(theme);
    const found = await readPrivateFile(this.file(theme.id), { maximum: maximumOriginal }).catch(() => null);
    try {
      const value: unknown = found && JSON.parse(found.bytes.toString());
      if (
        isRecord(value) &&
        typeof value.json === 'string' &&
        typeof value.css === 'string' &&
        Array.isArray(value.digests) &&
        value.digests.includes(theme.digest)
      )
        return {
          json: value.json,
          css: value.css,
          digests: value.digests,
          ...(Array.isArray(value.wallpapers) && isRecord(value.pictures)
            ? { wallpapers: value.wallpapers, pictures: value.pictures as Record<string, string> }
            : await this.brought(theme, files, { json: value.json, css: value.css })),
        };
    } catch {
      // What cannot be read counts as missing.
    }
    return { ...texts, digests: [], ...(await this.brought(theme, files, texts)) };
  }

  private palettes({ json }: Texts, scheme: string | null) {
    const { tokens = {}, dark = {}, schemes = [] } = JSON.parse(json) as Partial<ThemeManifest>;
    return themePalettes({ tokens, dark, schemes }, scheme, usual);
  }

  async colours(id: string, scheme: string | null = null): Promise<ThemeColours> {
    const { theme, loaded } = await this.installed(id);
    const { manifest, css } = loaded;
    const { mode, parts } = decidedBy(manifest, { css, scheme, windows: false });
    const isCopy = isThemeCopy(theme);
    const original = isCopy ? await this.original(theme) : undefined;
    const shown = themePalettes(manifest, scheme, usual);
    // A theme that looks the same by day and by night has one palette, which can change from light to dark.
    const now = mode ? { light: shown[mode], dark: shown[mode] } : shown;
    return {
      id,
      name: theme.name,
      digest: theme.digest,
      isCopy,
      scheme,
      hasColours: parts.includes('palette'),
      modes: mode ? [mode] : [...modes],
      palettes: now,
      usual: original ? this.palettes(original, null) : now,
      ...(await this.wallpapers(theme, loaded, original, scheme)),
    };
  }

  private async wallpapers(theme: ListedTheme, { manifest, assets }: LoadedTheme, original: Original | undefined, scheme: string | null) {
    const own = original
      ? (JSON.parse(original.json) as Partial<ThemeManifest>).wallpaper
      : (manifest.schemes.find(({ id }) => id === scheme)?.wallpaper ?? manifest.wallpaper);
    const all = original ? [...(original.wallpapers ?? [])] : themePictures(manifest);
    if (own && !all.some((one) => one.wallpaper === own) && assets.has(own)) {
      const { accent, background } = themePalettes(manifest, scheme, usual).light;
      all.splice(0, all.length, { name: 'Wallpaper', wallpaper: own, accent, background });
    }
    if (!own || !all.length) return {};
    // A theme only hands out what it uses itself, so the other pictures come from the theme that the copy was made from.
    const known = await this.store.installed();
    const source = known.state !== 'unknown' && known.themes.find(({ id }) => id === sourceOf(theme.id));
    const urlOf = (file: string) => (assets.has(file) ? { url: filesUrl(theme.digest, file) } : source ? { url: filesUrl(source.digest, file) } : {});
    return { wallpapers: { own, all: all.map((one) => ({ ...one, ...urlOf(one.wallpaper) })) } };
  }

  /** The colours that are on the screen come along, whichever scheme they belong to. Nothing is installed when it is not what somebody saw. */
  copy(id: string, scheme: string | null = null, seen: { as?: string; digest?: string; name?: string; undoCopy?: string } = {}, picture?: Buffer) {
    return this.writes.run('copies', async () => {
      const { theme, themes } = await this.installed(id);
      if (seen.digest && theme.digest !== seen.digest) throw changed();
      const { files, texts } = await this.files(theme);
      const named = nameOfCopy(
        theme,
        themes.map((entry) => entry.id),
      );
      if (seen.as && named.id !== seen.as) throw new ConflictException('Another copy was made meanwhile. Look at your themes again.');
      if (seen.name) named.name = seen.name;
      const copy = copyTheme(texts, { ...named, scheme });
      if (picture) {
        const wallpaper = `assets/wallpaper-${sha256Hex(picture).slice(0, 24)}.jpg`;
        files.set(wallpaper, picture);
        copy.json = JSON.stringify({ ...JSON.parse(copy.json), wallpaper }, null, 2);
      }
      const made = await this.store.install(this.withTexts(files, copy), 'file', { undoCopy: seen.undoCopy });
      return { ...named, digest: made.theme.digest };
    });
  }

  private withTexts(files: Map<string, Uint8Array>, { json, css }: Texts) {
    const next = new Map(files).set('theme.json', Buffer.from(json));
    if (css || files.has('theme.css')) next.set('theme.css', Buffer.from(css));
    return next;
  }

  /** What a change would show, also for a theme that would be copied first. */
  async planned(id: string, change: PaletteChange, scheme: string | null = null) {
    const before = await this.colours(id, scheme);
    const { palettes: after } = readableChange(before.palettes, before.modes.length === 1 ? inBoth(change, before.modes[0]) : change, true);
    return { before, after };
  }

  recolour(id: string, change: PaletteChange, expected?: string) {
    return this.writes.run('copies', async () => {
      const { after, before } = await this.planned(id, change);
      if (!before.isCopy) throw new ConflictException(`${before.name} stays as it is. Make an editable copy of it first.`);
      if (expected && before.digest !== expected) throw changed();
      const { theme } = await this.installed(id);
      const original = await this.original(theme);
      const { files } = await this.files(theme);
      const from = this.palettes(original, null);
      const next = this.withTexts(files, recolourTheme(original, from, after, original.wallpapers));
      const tint = tintOf(original, from, after);
      for (const [name, picture] of Object.entries(original.pictures ?? {})) {
        const bytes = Buffer.from(picture, 'base64');
        next.set(name, from.light.accent === after.light.accent ? bytes : repaintPng(bytes, tint));
      }
      const digest = sha256Hex(writePackage(next).bytes);
      if (digest === theme.digest) return this.colours(id);
      const digests = [...new Set([...original.digests, theme.digest, digest])].slice(-3);
      await fs.mkdir(path.dirname(this.file(id)), { recursive: true, mode: 0o700 });
      // Written first: whichever package a power cut leaves installed, its original colours are known.
      await writePrivateFile(this.file(id), `${JSON.stringify({ ...original, digests })}\n`);
      await this.store.install(next, 'file', { replace: theme.digest });
      await this.forgetRemoved();
      return this.colours(id);
    });
  }

  private async forgetRemoved() {
    const known = await this.store.installed();
    if (known.state === 'unknown') return;
    const kept = new Set(known.themes.map((theme) => `${theme.id}.json`));
    const folder = path.dirname(this.file('copy'));
    for (const name of await fs.readdir(folder)) if (name.endsWith('.json') && !kept.has(name)) await fs.rm(path.join(folder, name), { force: true });
  }
}
