import { enterBackupMutation } from '@/common/backup-maintenance';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, isMissing, readPrivateFile } from '@/common/read-private-file';
import { syncDirectory } from '@/common/sync-directory';
import { isRecord, sameJson, sha256Hex } from '@/common/values';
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
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { CheckedFolder } from '@runtipi/common/schemas/theme/check';
import { decidedBy, type LookPart } from '@runtipi/common/schemas/theme/decides';
import type { ThemeManifest } from '@runtipi/common/schemas/theme/manifest';
import { formatMessage } from '@runtipi/common/schemas/theme/messages';
import { assetTypes, contractVersion } from '@runtipi/common/schemas/theme/registry';
import { type } from 'arktype';
import fs from 'node:fs/promises';
import path from 'node:path';
import { settingsRestoreWaits } from '../system-backups/settings-restore-startup';
import { type Place, maximumPackage, readPackage, writePackage } from './theme-files';
import { checkTheme, themeOf } from './theme-check';
import { PUBLISHER, readPublisher } from './theme-publication';
import { type Known, type ListedTheme, type Readable, ThemeList, withdrawalOf } from './theme-list';
import {
  type Choice,
  choiceSchema,
  type InstalledTheme,
  maximumStored,
  maximumThemes,
  noChoice,
  type ThemeRecord,
  type Origin,
  rememberOrigins,
  sameOrigin,
} from './theme-schemas';

type Asset = Place & { type: string };
export type LoadedTheme = { manifest: ThemeManifest; css: string; look: Buffer; lookHash: string; assets: Map<string, Asset> };
export type Problem = { name: string; reason: string };
export type Current = Choice & { look: ReturnType<typeof lookAddress> | null; problem?: Problem };

export const filesUrl = (digest: string, file: string) => `/api/themes/files/${digest}/${file}`;
const lookName = (hash: string) => `look.${hash}.json`;
export const lookAddress = (
  { digest, source }: { digest: string; source?: InstalledTheme['source'] },
  { manifest: { id, name, version, api }, lookHash }: LoadedTheme,
) => ({
  id,
  name,
  version,
  api,
  url: filesUrl(digest, lookName(lookHash)),
  isReviewed: source === 'catalogue',
});
const damaged = 'Its files are damaged. An operator has to install it again.';
const unaccepted = 'It does not pass the check of this Orbis. Install a newer version of the theme.';
const retryAfter = 30_000;
const idleTime = 60 * 60_000;
const start = { level: 'error', file: 'theme.json', line: 1, column: 1 } as const;

const opensBin = (node: unknown): boolean =>
  Array.isArray(node)
    ? node.some(opensBin)
    : isRecord(node) &&
      ((node.name === 'desktop.icon' && node.action === 'open-page' && Array.isArray(node.target) && node.target.join('') === 'bin') ||
        Object.values(node).some(opensBin));

const showsWidgets = (node: unknown): boolean =>
  Array.isArray(node)
    ? node.some(showsWidgets)
    : isRecord(node) && ((node.type === 'slot' && node.name === 'widgets') || Object.values(node).some(showsWidgets));

/** The look, or one picture, font or sound, read out of its package. */
export async function readPart(file: string, loaded: LoadedTheme, name: string): Promise<{ bytes: Buffer; type: string } | null> {
  if (name === lookName(loaded.lookHash)) return { bytes: loaded.look, type: 'application/json; charset=utf-8' };
  const asset = loaded.assets.get(name);
  if (!asset) return null;
  const handle = await fs.open(file);
  try {
    const bytes = Buffer.alloc(asset.bytes);
    const { bytesRead } = await handle.read(bytes, 0, asset.bytes, asset.at);
    return bytesRead === asset.bytes ? { bytes, type: asset.type } : null;
  } finally {
    await handle.close();
  }
}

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
 * installs, updates or removes anything, so a power cut leaves the state before or after. See ThemeList for reading it.
 */
@Injectable()
export class ThemeStoreService implements OnApplicationBootstrap {
  private readonly writes = new KeyedQueue();
  private readonly loaded = new Map<string, Promise<LoadedTheme | { reason: string; until: number }>>();
  private readonly idle = new Map<string, NodeJS.Timeout>();

  private readonly list: ThemeList;
  private readonly undoable = new Map<string, { key: string; worn: boolean }>();

  constructor(
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
  ) {
    const describe = async (bytes: Buffer) => {
      const { id, name, version, api } = (await this.open(bytes)).manifest;
      return { id, name, version, api };
    };
    this.list = new ThemeList(
      (...names) => this.place(...names),
      describe,
      () => settingsRestoreWaits(this.config.get('directories').dataDir),
      logger,
    );
  }

  private place(...names: string[]) {
    return path.join(this.config.get('directories').dataDir, 'state', 'themes', ...names);
  }
  private packageFile(digest: string) {
    return this.place('packs', `${digest}.orbis`);
  }
  private choiceFile(account: number) {
    return this.place('accounts', `${account}.json`);
  }

  async installed(): Promise<Known> {
    const seen = await this.list.look();
    return seen === 'repairable' ? this.writes.run('themes', () => this.list.settle()) : seen;
  }

  repair(): Promise<Known> {
    return this.writes.run('themes', () => this.list.repair());
  }

  async onApplicationBootstrap() {
    const release = enterBackupMutation('installed themes');
    if (!release) return;
    try {
      await this.installed();
    } catch (error) {
      this.logger.error('The installed themes could not be read', error);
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

  /** Nothing changes while it is unknown what is there. */
  private change<T>(work: (known: Readable) => Promise<T>): Promise<T> {
    return this.writes.run('themes', async () => {
      const known = await this.list.settleForChange();
      if (known.state === 'unknown') throw new ServiceUnavailableException(known.reason);
      await this.directory('packs');
      await this.list.begin(known.record);
      const result = await work(known);
      if (known.state === 'healthy') await this.sweep().catch((error) => this.logger.warn('Old theme files stay until the next change.', error));
      return result;
    });
  }

  private async sweep() {
    const kept = await this.list.sweep();
    if (kept) for (const digest of this.loaded.keys()) if (!kept.has(digest)) this.loaded.delete(digest);
  }

  async install(
    files: Map<string, Uint8Array>,
    source: InstalledTheme['source'],
    options: { undoCopy?: string | undefined; replace?: string | undefined; expected?: { id: string; version: string; origin: Origin } } = {},
  ) {
    const checked = checkTheme(files);
    if (checked.kind === 'widget') throw new RefusedTheme([{ ...start, file: 'widget.json', message: 'This is a widget.', fix: 'Add it on Home.' }]);
    const manifest = themeOf(checked);
    if (!checked.ok || !manifest) throw new RefusedTheme(checked.messages);
    const { expected, replace } = options;
    if (expected && (manifest.id !== expected.id || manifest.version !== expected.version))
      throw new ConflictException('The store offered another theme than it announced. Nothing was installed.');
    const { bytes } = writePackage(files);
    if (bytes.length > maximumPackage)
      throw new RefusedTheme([{ ...start, message: 'The packed theme is larger than 32 MB.', fix: 'Save pictures smaller, for example as webp.' }]);
    const digest = sha256Hex(bytes);
    const { id, name, version, api } = manifest;
    const theme: InstalledTheme = {
      id,
      name,
      version,
      api,
      digest,
      bytes: bytes.length,
      addedAt: Date.now(),
      source,
      ...(expected ? { origin: expected.origin } : {}),
    };
    const withdrawn = await this.change(async ({ themes, record }) => {
      const current = themes.find((entry) => entry.id === id);
      if (source === 'file' && current?.digest !== replace) {
        if (!current) throw new ConflictException('The installed theme was removed. Add this theme again.');
        throw new ConflictException({
          statusCode: 409,
          message: `${current.name} ${current.version} is installed. Review it before replacing it with ${name} ${version}.`,
          installed: { id, name: current.name, version: current.version, source: current.source, digest: current.digest },
        });
      }
      const stopped = withdrawalOf(record, theme);
      if (stopped?.by === 'catalogue') throw new ConflictException(`${name} cannot be installed. It was withdrawn: ${stopped.reason}`);
      if (source === 'catalogue' && current?.source === 'file')
        throw new ConflictException(`Your own copy of ${name} is installed here. Remove it first, then install the one from the store.`);
      if (source === 'catalogue' && current && !sameOrigin(current.origin, theme.origin))
        throw new ConflictException(
          'This store or publisher differs from the installed copy. Remove the installed theme first if you want to switch.',
        );
      const others = themes.filter((entry) => entry.id !== id);

      if (others.length >= maximumThemes) throw new ConflictException(`This server already has ${maximumThemes} themes. Remove one, then try again.`);
      if (others.reduce((sum, entry) => sum + entry.bytes, bytes.length) > maximumStored)
        throw new ConflictException(`All themes together may take ${maximumStored / 1024 / 1024} MB. Remove one, then try again.`);
      await writePrivateFile(this.packageFile(digest), bytes);
      // Nothing gives way before its successor is known to work from the disk.
      await this.read(digest).catch((error) => {
        this.logger.error(`The stored package of ${id} cannot be used`, error);
        throw new InternalServerErrorException(`${name} could not be stored correctly. Nothing was changed. Try again.`);
      });
      const next = rememberOrigins(record, [theme]);
      if (!sameJson(record.fromStore, next.fromStore)) await this.list.writeRecord(next);
      // Left over from a removal that a power cut interrupted. Nobody chose the theme that is installed now.
      if (!current) await this.forgetChoices((chosen) => chosen === id);
      await this.list.writeList([...others, theme].sort((a, b) => (a.id < b.id ? -1 : 1)));
      this.loaded.delete(digest);
      if (options.undoCopy && !current) this.undoable.set(id, { key: options.undoCopy, worn: false });
      else if (!current || this.undoable.get(id)?.worn) this.undoable.delete(id);
      return stopped;
    });
    return { theme: { id, name, version, digest }, messages: checked.messages, ...(withdrawn ? { withdrawn: withdrawn.reason } : {}) };
  }

  async remove(id: string, digest?: string, undoCopy?: string) {
    await this.change(async ({ themes }) => {
      const theme = themes.find((entry) => entry.id === id);
      if (!theme) throw new NotFoundException('This theme is not installed.');
      if (digest && theme.digest !== digest) throw new ConflictException('This theme changed meanwhile. Look at it again.');
      if (undoCopy) {
        if (!digest || this.undoable.get(id)?.key !== undoCopy) throw new ConflictException('This copy may have been used since then.');
        for (const who of await this.accounts())
          if ((await this.readChoice(who)).theme === id) throw new ConflictException('This copy is still in use.');
      }
      await this.list.writeList(themes.filter((entry) => entry.id !== id));
      this.undoable.delete(id);
      if (!undoCopy) await this.forgetChoices((chosen) => chosen === id);
    });
  }

  async withdraw(id: string, reason: string | null) {
    await this.change(async ({ themes, record }) => {
      const theme = themes.find((entry) => entry.id === id);
      const said = record.own.filter((entry) => entry.id === id);
      if (!theme && !said.length) throw new NotFoundException('This theme is not installed.');
      if (reason === null && theme?.withdrawn?.by === 'catalogue')
        throw new ConflictException('The theme store withdrew it, so only the store can allow it again. You can still install it from a file.');
      const others = record.own.filter((entry) => entry.id !== id);
      const versions = said.filter(({ version }) => version !== undefined);
      const whole = { id, reason };
      const now = reason === null ? [...versions.map((entry) => ({ ...entry, reason })), whole] : [...versions, whole];
      await this.list.writeRecord({ ...record, own: [...others, ...now] });
    });
  }

  /** What a store withdrew, also for themes that are not installed. Answers whether it is at least as new as what was known. */
  async heed({ key, issue, withdrawn }: ThemeRecord['stores'][number]) {
    return this.change(async ({ record }) => {
      const before = record.stores.find((store) => store.key === key);
      if (before && issue < before.issue) return false;
      const stores = [...record.stores.filter((store) => store.key !== key), { key, issue, withdrawn }];
      if (!sameJson(before, stores.at(-1))) await this.list.writeRecord({ ...record, stores });
      return true;
    });
  }

  /** Choices of themes that are gone, left over from a removal that a power cut interrupted. */
  async forgetLeftovers() {
    const known = await this.installed();
    if (known.state === 'unknown') return;
    await this.writes.run('themes', () => this.forgetChoices((theme) => !known.themes.some(({ id }) => id === theme)));
  }

  private async accounts() {
    const names = await fs.readdir(this.place('accounts')).catch((error) => {
      if (isMissing(error)) return [];
      throw error;
    });
    return names.flatMap((name) => /^([1-9]\d*)\.json$/.exec(name)?.[1] ?? []).map(Number);
  }

  private async forgetChoices(isGone: (theme: string) => boolean) {
    for (const who of await this.accounts()) {
      const { theme } = await this.choice(who);
      if (theme !== null && isGone(theme)) await fs.rm(this.choiceFile(who), { force: true });
    }
  }

  private async readChoice(who: number): Promise<Choice> {
    const found = await readPrivateFile(this.choiceFile(who), { maximum: 4096 }).catch(absent);
    return found ? { ...noChoice, ...choiceSchema.assert(JSON.parse(found.bytes.toString())) } : noChoice;
  }

  /** A choice that cannot be read is the Orbis look. */
  async choice(who: number | null): Promise<Choice> {
    if (who === null) return noChoice;
    try {
      return await this.readChoice(who);
    } catch (error) {
      this.logger.warn('A chosen theme could not be read, so the Orbis look is shown.', error);
      return noChoice;
    }
  }

  async choose(who: number, value: unknown, expected?: Choice) {
    const given = choiceSchema(value);
    if (given instanceof type.errors) throw new BadRequestException('Choose one of the installed themes.');
    const choice: Choice = { ...noChoice, ...given };
    return this.writes.run('themes', async () => {
      if (expected && JSON.stringify(await this.choice(who)) !== JSON.stringify(expected)) throw new ConflictException('Theme changed locally.');
      if (choice.theme === null) {
        if (choice.scheme !== null) throw new BadRequestException('Only a theme has colour schemes.');
      } else {
        const found = await this.find(choice.theme, await this.list.settle());
        if ('reason' in found) throw new ConflictException(`${found.name} cannot be used. ${found.reason}`);
        if (choice.scheme !== null && !schemesOf(found.manifest).includes(choice.scheme))
          throw new BadRequestException(`${found.manifest.name} has no colour scheme with this name.`);
      }
      if (choice.theme === null && choice.mode === null) await fs.rm(this.choiceFile(who), { force: true });
      else {
        await this.directory('accounts');
        await writePrivateFile(this.choiceFile(who), `${JSON.stringify(choice)}\n`);
      }
      if (choice.theme) {
        const copy = this.undoable.get(choice.theme);
        if (copy?.worn) this.undoable.delete(choice.theme);
        else if (copy) copy.worn = true;
      }
      return this.resolve(choice, await this.list.settle());
    });
  }

  /** The key that proves which published themes come from this server, or nothing usable. */
  async publisher(): Promise<string | null> {
    try {
      const found = await readPrivateFile(this.place(PUBLISHER), { maximum: 4096 }).catch(absent);
      const text = found?.bytes.toString();
      return text && readPublisher(text) ? text : null;
    } catch {
      return null;
    }
  }

  async readPackageFile(digest: string) {
    const { bytes } = await readPrivateFile(this.packageFile(digest), { maximum: maximumPackage });
    if (sha256Hex(bytes) !== digest) throw new Error('The package changed on the disk.');
    return bytes;
  }

  /** Checks a package again, because this version of Orbis may know other names than the one that installed it. */
  private async open(bytes: Buffer, storedOnly = false) {
    const files = await readPackage(bytes, storedOnly);
    const checked = checkTheme(files);
    const manifest = themeOf(checked);
    if (!manifest) throw new Error(checked.messages.slice(0, 5).map(formatMessage).join('\n'));
    return { files, checked, manifest };
  }

  async describe(bytes: Buffer) {
    const { manifest, checked } = await this.open(bytes);
    const refusal = checked.messages.find(({ level }) => level === 'error');
    return {
      id: manifest.id,
      version: manifest.version,
      refusal: checked.ok ? null : `${refusal?.message ?? unaccepted} ${refusal?.fix ?? ''}`.trim(),
    };
  }

  private async read(digest: string) {
    return this.assemble(digest, await this.readPackageFile(digest));
  }

  /** What a browser gets of a package that is kept under this digest. */
  async assemble(digest: string, bytes: Buffer): Promise<LoadedTheme> {
    const { files, checked, manifest } = await this.open(bytes, true);
    if (!checked.ok) throw new RefusedTheme(checked.messages);
    const assets = new Map<string, Asset>();
    for (const name of checked.assets) {
      const contents = files.get(name);
      const kind = name.split('.').at(-1)?.toLowerCase() ?? '';
      if (contents && Object.hasOwn(assetTypes, kind))
        assets.set(name, {
          at: contents.byteOffset - bytes.byteOffset,
          bytes: contents.byteLength,
          type: assetTypes[kind as keyof typeof assetTypes],
        });
    }
    const look = Buffer.from(
      JSON.stringify({
        manifest,
        css: checked.css,
        templates: checked.templates,
        assets: Object.fromEntries([...assets.keys()].map((name) => [name, filesUrl(digest, name)])),
      }),
    );
    return { manifest, css: checked.css, look, lookHash: sha256Hex(look).slice(0, 32), assets };
  }

  /** What is withdrawn is decided by the list, so the package has to be what the list says. */
  private async readListed({ id, version, digest }: ListedTheme) {
    const loaded = await this.read(digest);
    if (loaded.manifest.id !== id || loaded.manifest.version !== version)
      throw new Error(`The package is ${loaded.manifest.id} ${loaded.manifest.version}, and the list says ${id} ${version}.`);
    return loaded;
  }

  /** A theme that nobody asks for any more takes no memory. */
  private forgetLater(digest: string) {
    clearTimeout(this.idle.get(digest));
    const timer = setTimeout(() => {
      this.loaded.delete(digest);
      this.idle.delete(digest);
    }, idleTime);
    this.idle.set(digest, timer.unref());
  }

  async load(theme: ListedTheme): Promise<LoadedTheme | { reason: string }> {
    if (theme.withdrawn) return { reason: `It was withdrawn: ${theme.withdrawn.reason}` };
    if (theme.api > contractVersion) return { reason: 'It was made for a newer Orbis. Update Orbis to use it.' };
    this.forgetLater(theme.digest);
    const known = this.loaded.get(theme.digest);
    const result = known && (await known);
    if (result && (!('until' in result) || result.until > Date.now())) return result;
    const loading = this.readListed(theme).catch((error) => {
      this.logger.error(`The theme ${theme.id} cannot be used`, error);
      return { reason: error instanceof RefusedTheme ? unaccepted : damaged, until: Date.now() + retryAfter };
    });
    this.loaded.set(theme.digest, loading);
    return loading;
  }

  private async find(id: string, known: Known): Promise<LoadedTheme | Problem> {
    if (known.state === 'unknown') return { name: 'This theme', reason: known.reason };
    const theme = known.themes.find((entry) => entry.id === id);
    if (!theme) return { name: 'This theme', reason: 'It is not installed.' };
    const loaded = await this.load(theme);
    return 'reason' in loaded ? { name: theme.name, reason: loaded.reason } : loaded;
  }

  private async resolve(choice: Choice, known: Known): Promise<Current> {
    if (choice.theme === null) return { ...choice, look: null };
    if (known.state === 'unknown') return { ...choice, look: null, problem: { name: 'Your theme', reason: known.reason } };
    const theme = known.themes.find((entry) => entry.id === choice.theme);
    if (!theme) return { ...noChoice, look: null };
    const loaded = await this.load(theme);
    if ('reason' in loaded) return { ...choice, look: null, problem: { name: theme.name, reason: loaded.reason } };
    return {
      ...choice,
      scheme: choice.scheme !== null && schemesOf(loaded.manifest).includes(choice.scheme) ? choice.scheme : null,
      look: lookAddress(theme, loaded),
    };
  }

  async current(who: number | null) {
    return this.resolve(await this.choice(who), await this.installed());
  }

  /** What a browser shows that nobody signed in with yet: the look of the owner. A theme that is not from the store may carry private pictures, so it stays hidden. */
  async currentForStrangers(owner: number | null): Promise<Current> {
    const [{ theme, scheme }, known] = await Promise.all([this.choice(owner), this.installed()]);
    const isPublic = known.themes.some(({ id, source }) => id === theme && source === 'catalogue');
    return this.resolve(isPublic ? { ...noChoice, theme, scheme } : noChoice, known);
  }

  /** What the theme of this account brings itself, so that its own settings for it have no effect. */
  async decides(who: number): Promise<LookPart[]> {
    const { theme: id, scheme } = await this.current(who);
    const loaded = id === null ? null : await this.find(id, await this.installed());
    if (!loaded || 'reason' in loaded) return [];
    const { manifest, css } = loaded;
    return decidedBy(manifest, { css, scheme, windows: manifest.presentation.pages === 'window' }).parts;
  }

  /** What the desktop of its theme has: a Recycle Bin, and with it icons that can be moved, removed and put back, and widgets beside them. */
  async desktopOf(who: number): Promise<{ bin: boolean; widgets: boolean }> {
    const { theme: id } = await this.current(who);
    const loaded = id === null ? null : await this.find(id, await this.installed());
    const look = loaded && !('reason' in loaded) ? (JSON.parse(loaded.look.toString()) as unknown) : undefined;
    return { bin: opensBin(look), widgets: showsWidgets(look) };
  }

  /** One file of a theme. Without a session only the theme that this browser may show exists. */
  async file(digest: string, name: string, shown: true | string | null): Promise<{ bytes: Buffer; type: string } | null> {
    const theme = (await this.installed()).themes.find((entry) => entry.digest === digest);
    if (!theme || (shown !== true && shown !== theme.id)) return null;
    const loaded = await this.load(theme);
    return 'reason' in loaded ? null : readPart(this.packageFile(digest), loaded, name);
  }
}
