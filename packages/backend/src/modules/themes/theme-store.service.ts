import { enterBackupMutation } from '@/common/backup-maintenance';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, isMissing, readPrivateFile } from '@/common/read-private-file';
import { syncDirectory } from '@/common/sync-directory';
import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  type OnApplicationBootstrap,
  UnprocessableEntityException,
} from '@nestjs/common';
import { type CheckedFolder, checkFolder } from '@runtipi/common/schemas/theme/check';
import type { ThemeManifest } from '@runtipi/common/schemas/theme/manifest';
import { formatMessage } from '@runtipi/common/schemas/theme/messages';
import { assetTypes, contractVersion } from '@runtipi/common/schemas/theme/registry';
import { TraversalError, type } from 'arktype';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type Place, maximumPackage, readPackage, writePackage } from './theme-files';
import {
  type Choice,
  choiceSchema,
  type Installed,
  type InstalledTheme,
  installedSchema,
  maximumStored,
  maximumThemes,
  noChoice,
} from './theme-schemas';

type Asset = Place & { type: string };
export type LoadedTheme = { manifest: ThemeManifest; look: Buffer; lookHash: string; assets: Map<string, Asset> };
export type Problem = { name: string; reason: string };
export type Current = Choice & { look: { id: string; name: string; version: string; api: number; url: string } | null; problem?: Problem };

export const filesUrl = (digest: string, file: string) => `/api/themes/files/${digest}/${file}`;
const lookName = (hash: string) => `look.${hash}.json`;
const nothing = (): Installed => ({ version: 1, themes: [] });
const damaged = 'Its files are damaged. An operator has to install it again.';
const unaccepted = 'It does not pass the check of this Orbis. Install a newer version of the theme.';
const listLost = 'Orbis lost its list of installed themes. Allow this theme again if you trust it.';
const retryAfter = 30_000;
const savedList = 'installed.saved.json';
const encodeList = (list: Installed) => `${JSON.stringify(installedSchema.assert(list))}\n`;
const start = { level: 'error', file: 'theme.json', line: 1, column: 1 } as const;

export const themeOf = ({ kind, manifest }: CheckedFolder) => (kind === 'theme' ? (manifest as ThemeManifest | null) : null);
/** The colour variants a theme offers, if this contract version knows them. */
const schemesOf = (manifest: ThemeManifest) =>
  ((manifest as { schemes?: unknown }).schemes as { id: string }[] | undefined)?.map(({ id }) => id) ?? [];

/** Refuses with the first finding as the message, and all of them for a client that can show a list. */
export class RefusedTheme extends UnprocessableEntityException {
  constructor(messages: CheckedFolder['messages']) {
    const first = messages.find(({ level }) => level === 'error');
    super({ statusCode: 422, message: first ? `${first.message} ${first.fix}` : 'This theme cannot be used.', messages });
  }
}

/**
 * Each theme is one file named after its contents, and one list says which of them are installed. Only replacing that list
 * installs, updates or removes anything, so a power cut leaves the state before or after.
 */
@Injectable()
export class ThemeStoreService implements OnApplicationBootstrap {
  private readonly writes = new KeyedQueue();
  private readonly loaded = new Map<string, Promise<LoadedTheme | { reason: string; until: number }>>();

  constructor(
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {}

  private place(...names: string[]) {
    return path.join(this.config.get('directories').dataDir, 'state', 'themes', ...names);
  }
  private packageFile(digest: string) {
    return this.place('packs', `${digest}.orbis`);
  }
  private choiceFile(who: number | 'sign-in') {
    return who === 'sign-in' ? this.place('sign-in.json') : this.place('accounts', `${who}.json`);
  }

  private async readList(name = 'installed.json'): Promise<Installed | null> {
    const found = await readPrivateFile(this.place(name), { maximum: 1024 * 1024 }).catch(absent);
    return found && installedSchema.assert(JSON.parse(found.bytes.toString()));
  }

  async installed(): Promise<Installed> {
    try {
      return (await this.readList()) ?? nothing();
    } catch (error) {
      this.logger.error('The list of installed themes cannot be read, so the Orbis look is shown', error);
      return nothing();
    }
  }

  /** The second copy knows where each theme came from and what was withdrawn. */
  private async repairList(): Promise<Installed> {
    const list = (await this.readList(savedList).catch(() => null)) ?? (await this.rebuildList());
    await fs.copyFile(this.place('installed.json'), this.place('installed.json.damaged')).catch(() => undefined);
    await this.writeList(list);
    return list;
  }

  /** Every package describes itself, but not whether it was withdrawn. So none of them is used before an operator allows it. */
  private async rebuildList(): Promise<Installed> {
    const themes = new Map<string, InstalledTheme>();
    const withdrawn = { reason: listLost, by: 'operator' as const };
    for (const name of await fs.readdir(this.place('packs'))) {
      const digest = /^([a-f0-9]{64})\.orbis$/.exec(name)?.[1];
      if (!digest) continue;
      const { size, mtimeMs } = await fs.lstat(this.place('packs', name));
      const found = await this.readPackageFile(digest)
        .then((bytes) => this.open(bytes))
        .catch(() => null);
      if (!found) continue;
      const { id, name: title, version, api } = found.manifest;
      const before = themes.get(id);
      if (!before || before.addedAt < mtimeMs)
        themes.set(id, { id, name: title, version, api, digest, bytes: size, addedAt: Math.floor(mtimeMs), source: 'file', withdrawn });
    }
    return { version: 1, themes: [...themes.values()].slice(0, maximumThemes) };
  }

  private async writeList(list: Installed) {
    await writePrivateFile(this.place('installed.json'), encodeList(list));
    await this.saveList(list);
  }

  private async saveList(list: Installed) {
    try {
      const found = await readPrivateFile(this.place(savedList), { maximum: 1024 * 1024 }).catch(() => null);
      if (found?.bytes.toString() !== encodeList(list)) await writePrivateFile(this.place(savedList), encodeList(list));
    } catch (error) {
      this.logger.warn('The second copy of the list of themes is written at the next change.', error);
    }
  }

  async onApplicationBootstrap() {
    const release = enterBackupMutation('installed themes');
    if (!release) return;
    try {
      const list = await this.readList().catch(() => this.change(async (state) => state));
      if (list) await this.saveList(list);
    } catch (error) {
      this.logger.error('The list of installed themes could not be repaired', error);
    } finally {
      release();
    }
  }

  private async directory(...names: string[]) {
    const directory = this.place(...names);
    if (await fs.mkdir(directory, { recursive: true, mode: 0o700 })) {
      await syncDirectory(this.place());
      await syncDirectory(path.dirname(this.place()));
    }
  }

  /** Changes the list, then forgets what nothing refers to any more. */
  change<T>(work: (state: Installed, commit: (next: Installed) => Promise<void>) => Promise<T>): Promise<T> {
    return this.writes.run('themes', async () => {
      await this.directory('packs');
      const found = await this.readList().catch((error) => {
        if (error instanceof SyntaxError || error instanceof type.errors || error instanceof TraversalError) return this.repairList();
        throw error;
      });
      const state = found ?? nothing();
      const result = await work(state, (next) => this.writeList(next));
      await this.sweep().catch((error) => this.logger.warn('Old theme files stay until the next change.', error));
      return result;
    });
  }

  private async sweep() {
    const kept = new Set(((await this.readList()) ?? nothing()).themes.map(({ digest }) => digest));
    for (const name of await fs.readdir(this.place('packs'))) {
      const digest = /^([a-f0-9]{64})\.orbis(?:\.[a-f0-9-]{36}\.tmp)?$/.exec(name)?.[1];
      if (digest && !(name.endsWith('.orbis') && kept.has(digest))) await fs.rm(this.place('packs', name), { force: true });
    }
    for (const digest of this.loaded.keys()) if (!kept.has(digest)) this.loaded.delete(digest);
  }

  async install(files: Map<string, Uint8Array>, source: InstalledTheme['source'], expected?: { id: string; version: string }) {
    const checked = checkFolder(files);
    if (checked.kind === 'widget') throw new RefusedTheme([{ ...start, file: 'widget.json', message: 'This is a widget.', fix: 'Add it on Home.' }]);
    const manifest = themeOf(checked);
    if (!checked.ok || !manifest) throw new RefusedTheme(checked.messages);
    if (expected && (manifest.id !== expected.id || manifest.version !== expected.version))
      throw new ConflictException('The store offered another theme than it announced. Nothing was installed.');
    const { bytes } = writePackage(files);
    if (bytes.length > maximumPackage)
      throw new RefusedTheme([{ ...start, message: 'The packed theme is larger than 32 MB.', fix: 'Save pictures smaller, for example as webp.' }]);
    const digest = sha256Hex(bytes);
    const { id, name, version, api } = manifest;
    const theme: InstalledTheme = { id, name, version, api, digest, bytes: bytes.length, addedAt: Date.now(), source };
    await this.change(async (state, commit) => {
      const others = state.themes.filter((entry) => entry.id !== id);
      const known = others.length !== state.themes.length;
      if (others.length >= maximumThemes) throw new ConflictException(`This server already has ${maximumThemes} themes. Remove one, then try again.`);
      if (others.reduce((sum, entry) => sum + entry.bytes, bytes.length) > maximumStored)
        throw new ConflictException(`All themes together may take ${maximumStored / 1024 / 1024} MB. Remove one, then try again.`);
      await writePrivateFile(this.packageFile(digest), bytes);
      // Nothing gives way before its successor is known to work from the disk.
      await this.read(digest).catch((error) => {
        this.logger.error(`The stored package of ${id} cannot be used`, error);
        throw new InternalServerErrorException(`${name} could not be stored correctly. Nothing was changed. Try again.`);
      });
      // Left over from a removal that a power cut interrupted. Nobody chose the theme that is installed now.
      if (!known) await this.forgetChoices(id);
      await commit({ ...state, themes: [...others, theme].sort((a, b) => (a.id < b.id ? -1 : 1)) });
      this.loaded.delete(digest);
    });
    return { theme: { id, name, version }, messages: checked.messages };
  }

  async remove(id: string) {
    await this.change(async (state, commit) => {
      if (!state.themes.some((entry) => entry.id === id)) throw new NotFoundException('This theme is not installed.');
      await commit({ ...state, themes: state.themes.filter((entry) => entry.id !== id) });
      await this.forgetChoices(id);
    });
  }

  async withdraw(id: string, reason: string | null) {
    await this.change(async (state, commit) => {
      if (!state.themes.some((entry) => entry.id === id)) throw new NotFoundException('This theme is not installed.');
      await commit({
        ...state,
        themes: state.themes.map((entry) => {
          if (entry.id !== id) return entry;
          const { withdrawn: _before, ...rest } = entry;
          return reason === null ? rest : { ...rest, withdrawn: { reason, by: 'operator' as const } };
        }),
      });
    });
  }

  private async forgetChoices(id: string) {
    const names = await fs.readdir(this.place('accounts')).catch((error) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const accounts = names.flatMap((name) => /^([1-9]\d*)\.json$/.exec(name)?.[1] ?? []).map(Number);
    for (const who of ['sign-in' as const, ...accounts])
      if ((await this.choice(who)).theme === id) await fs.rm(this.choiceFile(who), { force: true });
  }

  /** A choice that cannot be read is the Orbis look. */
  async choice(who: number | 'sign-in'): Promise<Choice> {
    try {
      const found = await readPrivateFile(this.choiceFile(who), { maximum: 4096 }).catch(absent);
      return found ? { ...noChoice, ...choiceSchema.assert(JSON.parse(found.bytes.toString())) } : noChoice;
    } catch (error) {
      this.logger.warn('A chosen theme could not be read, so the Orbis look is shown.', error);
      return noChoice;
    }
  }

  async choose(who: number | 'sign-in', value: unknown) {
    const given = choiceSchema(value);
    if (given instanceof type.errors) throw new BadRequestException('Choose one of the installed themes.');
    const choice: Choice = { ...noChoice, ...given };
    return this.writes.run('themes', async () => {
      if (choice.theme === null) {
        if (choice.scheme !== null) throw new BadRequestException('Only a theme has colour schemes.');
      } else {
        const found = await this.find(choice.theme);
        if ('reason' in found) throw new ConflictException(`${found.name} cannot be used. ${found.reason}`);
        if (choice.scheme !== null && !schemesOf(found.manifest).includes(choice.scheme))
          throw new BadRequestException(`${found.manifest.name} has no colour scheme with this name.`);
      }
      if (choice.theme === null && choice.mode === null) await fs.rm(this.choiceFile(who), { force: true });
      else {
        await this.directory(...(who === 'sign-in' ? [] : ['accounts']));
        await writePrivateFile(this.choiceFile(who), `${JSON.stringify(choice)}\n`);
      }
      return this.resolve(choice);
    });
  }

  async readPackageFile(digest: string) {
    const { bytes } = await readPrivateFile(this.packageFile(digest), { maximum: maximumPackage });
    if (sha256Hex(bytes) !== digest) throw new Error('The package changed on the disk.');
    return bytes;
  }

  /** Checks a package again, because this version of Orbis may know other names than the one that installed it. */
  private async open(bytes: Buffer) {
    const files = await readPackage(bytes);
    const checked = checkFolder(files);
    const manifest = themeOf(checked);
    if (!manifest) throw new Error(checked.messages.slice(0, 5).map(formatMessage).join('\n'));
    return { files, checked, manifest };
  }

  async describe(bytes: Buffer) {
    const { manifest, checked } = await this.open(bytes);
    return { id: manifest.id, ok: checked.ok };
  }

  private async read(digest: string): Promise<LoadedTheme> {
    const { files, checked, manifest } = await this.open(await this.readPackageFile(digest));
    if (!checked.ok) throw new RefusedTheme(checked.messages);
    const { places } = writePackage(files);
    const assets = new Map<string, Asset>();
    for (const name of checked.assets) {
      const place = places.get(name);
      const kind = name.split('.').at(-1)?.toLowerCase() ?? '';
      if (place && Object.hasOwn(assetTypes, kind)) assets.set(name, { ...place, type: assetTypes[kind as keyof typeof assetTypes] });
    }
    const look = Buffer.from(
      JSON.stringify({
        manifest,
        css: checked.css,
        templates: checked.templates,
        assets: Object.fromEntries([...assets.keys()].map((name) => [name, filesUrl(digest, name)])),
      }),
    );
    return { manifest, look, lookHash: sha256Hex(look).slice(0, 32), assets };
  }

  async load(theme: InstalledTheme): Promise<LoadedTheme | { reason: string }> {
    if (theme.withdrawn) return { reason: `It was withdrawn: ${theme.withdrawn.reason}` };
    if (theme.api > contractVersion) return { reason: 'It was made for a newer Orbis. Update Orbis to use it.' };
    const known = this.loaded.get(theme.digest);
    const result = known && (await known);
    if (result && (!('until' in result) || result.until > Date.now())) return result;
    const loading = this.read(theme.digest).catch((error) => {
      this.logger.error(`The theme ${theme.id} cannot be used`, error);
      return { reason: error instanceof RefusedTheme ? unaccepted : damaged, until: Date.now() + retryAfter };
    });
    this.loaded.set(theme.digest, loading);
    return loading;
  }

  private async find(id: string): Promise<LoadedTheme | Problem> {
    const theme = (await this.installed()).themes.find((entry) => entry.id === id);
    if (!theme) return { name: 'This theme', reason: 'It is not installed.' };
    const loaded = await this.load(theme);
    return 'reason' in loaded ? { name: theme.name, reason: loaded.reason } : loaded;
  }

  private async resolve(choice: Choice): Promise<Current> {
    if (choice.theme === null) return { ...choice, look: null };
    const theme = (await this.installed()).themes.find((entry) => entry.id === choice.theme);
    if (!theme) return { ...noChoice, look: null };
    const loaded = await this.load(theme);
    if ('reason' in loaded) return { ...choice, look: null, problem: { name: theme.name, reason: loaded.reason } };
    const { id, name, version, api } = loaded.manifest;
    return {
      ...choice,
      scheme: choice.scheme !== null && schemesOf(loaded.manifest).includes(choice.scheme) ? choice.scheme : null,
      look: { id, name, version, api, url: filesUrl(theme.digest, lookName(loaded.lookHash)) },
    };
  }

  async current(who: number | 'sign-in') {
    return this.resolve(await this.choice(who));
  }

  /** One file of a theme. Without a session only the theme of the sign-in screen exists. */
  async file(digest: string, name: string, signedIn: boolean): Promise<{ bytes: Buffer; type: string } | null> {
    const theme = (await this.installed()).themes.find((entry) => entry.digest === digest);
    if (!theme || (!signedIn && (await this.choice('sign-in')).theme !== theme.id)) return null;
    const loaded = await this.load(theme);
    if ('reason' in loaded) return null;
    if (name === lookName(loaded.lookHash)) return { bytes: loaded.look, type: 'application/json; charset=utf-8' };
    const asset = loaded.assets.get(name);
    if (!asset) return null;
    const handle = await fs.open(this.packageFile(digest));
    try {
      const bytes = Buffer.alloc(asset.bytes);
      const { bytesRead } = await handle.read(bytes, 0, asset.bytes, asset.at);
      return bytesRead === asset.bytes ? { bytes, type: asset.type } : null;
    } finally {
      await handle.close();
    }
  }
}
