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
import { copyTheme, inBoth, isThemeCopy, nameOfCopy, type Palettes, recolourTheme, themePalettes } from '@runtipi/common/schemas/theme/recolour';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readPackage, writePackage } from './theme-files';
import type { ListedTheme } from './theme-list';
import { ThemeStoreService } from './theme-store.service';

type Texts = { json: string; css: string };
/** What the copy was before its colours were edited. `digests` are the packages made from it. */
type Original = Texts & { digests: string[] };
const changed = () => new ConflictException('This theme changed meanwhile. Look at it again.');
const maximumOriginal = 4 * 1024 * 1024;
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

  /** Without a usable record the colours of now are the original ones. */
  private async original(theme: ListedTheme): Promise<Original> {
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
        return { json: value.json, css: value.css, digests: value.digests };
    } catch {
      // What cannot be read counts as missing.
    }
    return { ...(await this.files(theme)).texts, digests: [] };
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
      usual: isCopy ? this.palettes(await this.original(theme), null) : now,
    };
  }

  /** The colours that are on the screen come along, whichever scheme they belong to. Nothing is installed when it is not what somebody saw. */
  copy(id: string, scheme: string | null = null, seen: { as?: string; digest?: string } = {}) {
    return this.writes.run('copies', async () => {
      const { theme, themes } = await this.installed(id);
      if (seen.digest && theme.digest !== seen.digest) throw changed();
      const { files, texts } = await this.files(theme);
      const named = nameOfCopy(
        theme,
        themes.map((entry) => entry.id),
      );
      if (seen.as && named.id !== seen.as) throw new ConflictException('Another copy was made meanwhile. Look at your themes again.');
      const made = await this.store.install(this.withTexts(files, copyTheme(texts, { ...named, scheme })), 'file');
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
      const next = this.withTexts(files, recolourTheme(original, this.palettes(original, null), after));
      const digest = sha256Hex(writePackage(next).bytes);
      if (digest === theme.digest) return this.colours(id);
      const digests = [...new Set([...original.digests, theme.digest, digest])].slice(-3);
      await fs.mkdir(path.dirname(this.file(id)), { recursive: true, mode: 0o700 });
      // Written first: whichever package a power cut leaves installed, its original colours are known.
      await writePrivateFile(this.file(id), `${JSON.stringify({ json: original.json, css: original.css, digests })}\n`);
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
