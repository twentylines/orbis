import { enterBackupMutation } from '@/common/backup-maintenance';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { syncDirectory } from '@/common/sync-directory';
import { copyTheme, isThemeCopy, nameOfCopy } from '@runtipi/common/schemas/theme/recolour';
import { sameJson, sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { type } from 'arktype';
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkTheme, themeOf } from './theme-check';
import { maximumPackage, readPackage, writePackage } from './theme-files';
import { installedThemeSchema, maximumStored, themeIdSchema } from './theme-schemas';
import { type LoadedTheme, lookAddress, readPart, ThemeStoreService } from './theme-store.service';

export const maximumDrafts = 24;
const day = 24 * 60 * 60_000;
const byId = (a: ThemeDraft, b: ThemeDraft) => (a.id < b.id ? -1 : 1);
const draftSchema = type({
  id: themeIdSchema,
  name: 'string <= 60',
  version: 'string <= 60',
  digest: installedThemeSchema.get('digest'),
  bytes: installedThemeSchema.get('bytes'),
  ok: 'boolean',
  from: "'person' | 'ai'",
  at: installedThemeSchema.get('addedAt'),
}).onUndeclaredKey('reject');
export type ThemeDraft = typeof draftSchema.infer;
const listSchema = type({ version: '1', drafts: draftSchema.array().atMostLength(maximumDrafts) }).onUndeclaredKey('reject');
export type Version = 'draft' | 'installed';

const LIST = 'list.json';
const draftsFolder = (dataDir: string) => path.join(dataDir, 'state', 'themes', 'drafts');
/** Drafts stay on this server, so a backup has to say that it goes without them. */
export const hasDrafts = async (dataDir: string) => ((await fs.readdir(draftsFolder(dataDir)).catch(absent)) ?? []).some((name) => name !== LIST);
export type Styles = { addCss?: string; rewrite?: boolean };
const gone = () => new NotFoundException('This draft is no longer there.');
const start = { level: 'error', file: 'theme.json', line: 1, column: 1 } as const;

/** Themes somebody works on. Nobody sees them before a person has looked at exactly these files and installed them. */
@Injectable()
export class ThemeDraftsService {
  private readonly unfinished = new Map<ThemeDraft, () => boolean>();
  private cleanup?: ReturnType<typeof setInterval>;
  private readonly writes = new KeyedQueue();
  private readonly loaded = new Map<string, Promise<LoadedTheme>>();

  constructor(
    private readonly config: ConfigurationService,
    private readonly store: ThemeStoreService,
    private readonly logger: LoggerService,
  ) {}

  private place(...names: string[]) {
    return path.join(draftsFolder(this.config.get('directories').dataDir), ...names);
  }
  private packageFile(digest: string) {
    return this.place(`${digest}.orbis`);
  }

  async list(): Promise<ThemeDraft[]> {
    const found = await readPrivateFile(this.place(LIST), { maximum: 256 * 1024 }).catch(absent);
    try {
      const saved: ThemeDraft[] = found ? listSchema.assert(JSON.parse(found.bytes.toString())).drafts : [];
      for (const [draft, active] of this.unfinished) {
        if (Date.now() - draft.at < day || active()) saved.push(draft);
      }
      return saved.sort(byId);
    } catch (error) {
      this.logger.error('The list of theme drafts is damaged', error);
      throw new ServiceUnavailableException('Orbis cannot read the list of theme drafts. An operator can delete all drafts to start again.');
    }
  }

  onApplicationBootstrap() {
    this.cleanup = setInterval(() => void this.expire(), 60 * 60_000).unref();
    return this.expire(true);
  }

  onModuleDestroy() {
    clearInterval(this.cleanup);
  }

  private async expire(starting = false) {
    if (!starting && !this.unfinished.size) return;
    const release = enterBackupMutation('unfinished theme copies');
    if (!release) return;
    try {
      await this.writes.run('drafts', async () => {
        if (starting && !(await fs.stat(this.place(LIST)).catch(absent))) return;
        const kept = await this.list();
        await this.sweep(kept);
      });
    } catch (error) {
      this.logger.warn('Could not discard unfinished theme copies', error);
    } finally {
      release();
    }
  }

  private async find(id: string) {
    const draft = (await this.list()).find((entry) => entry.id === id);
    if (!draft) throw gone();
    return draft;
  }

  private async bytes({ digest }: Pick<ThemeDraft, 'digest'>) {
    const { bytes } = await readPrivateFile(this.packageFile(digest), { maximum: maximumPackage });
    if (sha256Hex(bytes) !== digest) throw new ServiceUnavailableException('The files of this draft are damaged. Discard it and save it again.');
    return bytes;
  }

  /** Like every copy it has the colours that are on the screen, without the other schemes of the theme. */
  async clone(from: string, name: string, scheme: string | null = null, active?: () => boolean) {
    const known = await this.store.installed();
    if (known.state === 'unknown') throw new ServiceUnavailableException(known.reason);
    const theme = known.themes.find((one) => one.id === from);
    if (!theme) throw new NotFoundException('This theme is not installed.');
    const taken = [...known.themes, ...(await this.list())];
    if (taken.some((one) => one.name.toLowerCase() === name.toLowerCase())) throw new ConflictException('A theme or draft already has this name.');
    const { id } = nameOfCopy(
      theme,
      taken.map((one) => one.id),
    );
    const files = await readPackage((await this.package(from, 'installed')).bytes);
    const [json = '', css = ''] = ['theme.json', 'theme.css'].map((file) => Buffer.from(files.get(file) ?? '').toString());
    const copy = copyTheme({ json, css }, { id, name, scheme });
    files.set('theme.json', Buffer.from(copy.json));
    if (css) files.set('theme.css', Buffer.from(copy.css));
    return this.save(files, 'ai', undefined, true, active);
  }

  /** An AI may only write over the draft of a person when `replaces` shows that it has read it. */
  async save(files: Map<string, Uint8Array>, from: ThemeDraft['from'], replaces?: string, ownDraft = false, active?: () => boolean) {
    const checked = checkTheme(files);
    const { messages, ok } = checked;
    const { id = '', name = '', version = '' } = checked.manifest ?? {};
    // Without a usable name there is no place to keep it. Every other mistake can wait for the next edit.
    if (checked.kind !== 'theme')
      return {
        saved: false as const,
        messages: [{ ...start, file: 'widget.json', message: 'This is a widget.', fix: 'Save it as a widget draft.' }],
      };
    if (!themeIdSchema.allows(id)) return { saved: false as const, messages };
    const { bytes } = writePackage(files);
    if (bytes.length > maximumPackage)
      return {
        saved: false as const,
        messages: [...messages, { ...start, message: 'The packed theme is larger than 32 MB.', fix: 'Save pictures smaller, for example as webp.' }],
      };
    const draft: ThemeDraft = { id, name: name || id, version, digest: sha256Hex(bytes), bytes: bytes.length, ok, from, at: Date.now() };
    await this.writes.run('drafts', async () => {
      const drafts = await this.list();
      const before = drafts.find((entry) => entry.id === id);
      if (ownDraft) {
        const known = await this.store.installed();
        if (known.state === 'unknown') throw new ServiceUnavailableException(known.reason);
        if (known.themes.some((one) => one.id === id))
          throw new ConflictException('Use clone_theme to make a separate copy of this installed theme.');
        if (before && isThemeCopy({ id, source: 'file' })) {
          const old = themeOf(checkTheme(await readPackage(await this.bytes(before))));
          const next = themeOf(checked);
          if (old && (old.name !== next?.name || !sameJson(old.author, next?.author) || old.licence !== next?.licence))
            throw new ConflictException('Keep the copy’s name and the original author and licence.');
        }
      }
      if (ownDraft && (before?.from === 'person' || before?.digest !== replaces))
        throw new ConflictException('This draft belongs to someone else or changed meanwhile. Use another id.');
      if (from === 'ai' && before?.from === 'person' && before.digest !== replaces)
        throw new ConflictException(
          `A person is working on a draft of "${id}". Read that draft first and send its digest as "replaces", or use another id.`,
        );
      const others = drafts.filter((entry) => entry !== before);
      const saved = others.filter((entry) => !this.unfinished.has(entry));
      if (active && others.length - saved.length >= maximumDrafts) throw new ConflictException('Discard an unfinished copy before making another.');
      if (!active && saved.length >= maximumDrafts)
        throw new ConflictException(`Orbis keeps up to ${maximumDrafts} theme drafts. Discard one first.`);
      if (others.reduce((sum, entry) => sum + entry.bytes, bytes.length) > maximumStored)
        throw new ConflictException(`All theme drafts together may take ${maximumStored / 1024 / 1024} MB. Discard one first.`);
      if (await fs.mkdir(this.place(), { recursive: true, mode: 0o700 })) {
        await syncDirectory(path.dirname(this.place()));
        await syncDirectory(path.dirname(path.dirname(this.place())));
      }
      await writePrivateFile(this.packageFile(draft.digest), bytes);
      await this.write([...others, draft], active && { draft, active });
    });
    return { saved: true as const, id, name: draft.name, version, digest: draft.digest, ok, messages };
  }

  private async write(drafts: ThemeDraft[], clone?: { draft: ThemeDraft; active: () => boolean }) {
    const saved = drafts.filter((entry) => entry !== clone?.draft && !this.unfinished.has(entry));
    await writePrivateFile(this.place(LIST), `${JSON.stringify({ version: 1, drafts: saved.sort(byId) })}\n`);
    if (clone) this.unfinished.set(clone.draft, clone.active);
    await this.sweep(drafts);
  }

  private async sweep(drafts: ThemeDraft[]) {
    for (const entry of this.unfinished.keys()) if (!drafts.includes(entry)) this.unfinished.delete(entry);
    const kept = new Set([LIST, ...drafts.map(({ digest }) => `${digest}.orbis`)]);
    for (const name of await fs.readdir(this.place()))
      if (/^[a-f0-9]{64}\.orbis$/.test(name) && !kept.has(name)) await fs.rm(this.place(name), { force: true });
    for (const digest of this.loaded.keys()) if (!kept.has(`${digest}.orbis`)) this.loaded.delete(digest);
  }

  async discard(id: string) {
    await this.writes.run('drafts', async () => {
      const drafts = await this.list();
      if (!drafts.some((entry) => entry.id === id)) throw gone();
      await this.write(drafts.filter((entry) => entry.id !== id));
    });
  }

  /** The way out when the list is damaged. */
  async discardAll() {
    await this.writes.run('drafts', async () => {
      await fs.rm(this.place(), { recursive: true, force: true });
      this.unfinished.clear();
    });
  }

  private load({ digest }: ThemeDraft) {
    const loading = this.loaded.get(digest) ?? this.bytes({ digest }).then((bytes) => this.store.assemble(digest, bytes));
    this.loaded.set(digest, loading);
    loading.catch(() => this.loaded.delete(digest));
    return loading;
  }

  /** What a person looks at before the theme is installed. `look` is there as soon as it can be shown. */
  async review(id: string) {
    const draft = await this.find(id);
    const files = await readPackage(await this.bytes(draft));
    const { ok, messages, manifest } = checkTheme(files);
    const installed = (await this.store.installed()).themes.find((theme) => theme.id === id);
    return {
      ...draft,
      ok,
      messages,
      manifest,
      installed: installed
        ? { digest: installed.digest, version: installed.version, source: installed.source, same: installed.digest === draft.digest }
        : null,
      look: ok ? lookAddress(draft, await this.load(draft)) : null,
    };
  }

  /** Installs exactly what `digest` names, so a draft that was changed meanwhile does not slip through. */
  async approve(id: string, digest: string, replace?: string) {
    const draft = await this.find(id);
    if (draft.digest !== digest) throw new ConflictException('This draft was changed meanwhile. Look at it again before you install it.');
    const result = await this.store.install(await readPackage(await this.bytes(draft)), 'file', { replace });
    await this.writes.run('drafts', async () => {
      const drafts = await this.list();
      await this.write(drafts.filter((entry) => entry.id !== id || entry.digest !== digest));
    });
    return result;
  }

  async file(digest: string, name: string) {
    const draft = (await this.list()).find((entry) => entry.digest === digest);
    const loaded = draft && (await this.load(draft).catch(() => null));
    return loaded ? readPart(this.packageFile(digest), loaded, name).catch(absent) : null;
  }

  /** One pack file as it is, to keep, share or edit by hand. */
  async package(id: string, version: Version): Promise<{ id: string; version: string; digest: string; bytes: Buffer }> {
    if (version === 'draft') {
      const draft = await this.find(id);
      return { id, version: draft.version, digest: draft.digest, bytes: await this.bytes(draft) };
    }
    const known = await this.store.installed();
    if (known.state === 'unknown') throw new ServiceUnavailableException(known.reason);
    const theme = known.themes.find((entry) => entry.id === id);
    if (!theme) throw new NotFoundException('This theme is not installed.');
    const bytes = await this.store.readPackageFile(theme.digest).catch((error) => {
      this.logger.error(`The package of ${id} cannot be read`, error);
      throw new ServiceUnavailableException(`The files of ${theme.name} are damaged. Install it again.`);
    });
    return { id, version: theme.version, digest: theme.digest, bytes };
  }

  async texts(id: string, version: Version) {
    const { bytes, ...pack } = await this.package(id, version);
    const files = [...(await readPackage(bytes))];
    const isText = (name: string) => (name.startsWith('assets/') ? /\.svg$/i : /\.(?:json|css|html|md|txt)$|^(?:README|LICEN[CS]E)$/i).test(name);
    return {
      ...pack,
      files: Object.fromEntries(files.filter(([name]) => isText(name)).map(([name, contents]) => [name, Buffer.from(contents).toString()])),
      others: files.filter(([name]) => !isText(name)).map(([name, contents]) => ({ name, bytes: contents.byteLength })),
    };
  }

  /** A sent file replaces the whole one, which is easy to forget with a style sheet of thousands of lines. */
  private styled(before: Uint8Array | undefined, sent: Uint8Array | undefined, { addCss, rewrite }: Styles) {
    const old = Buffer.from(before ?? '').toString();
    const next = sent && Buffer.from(sent).toString();
    if (next !== undefined && !rewrite && old.length > 2000 && next.length < old.length / 2)
      throw new BadRequestException(
        `theme.css has ${old.length} characters and yours has ${next.length}. A sent file replaces the whole file, so the theme would lose its look. Send only new rules as addCss. Pass rewrite: true only when the person wants a completely different design.`,
      );
    return addCss ? Buffer.from(`${(next ?? old).trimEnd()}\n\n${addCss.trim()}\n`) : sent;
  }

  /**
   * Text cannot carry pictures, fonts and sounds, so those of the theme stay. With `onto` its other files stay too, and only
   * what was sent is new. `gone` names the texts of the theme that were not sent and do not stay.
   */
  async completed(sent: Map<string, Uint8Array>, onto?: { id: string; version: Version }, ownDraft = false, styles: Styles = {}) {
    if (styles.addCss && !onto) throw new BadRequestException('addCss needs onto: the theme these rules are added to.');
    const id = onto?.id ?? themeOf(checkTheme(sent))?.id;
    if (!id || !themeIdSchema.allows(id)) return { files: sent, gone: [] };
    const before = onto
      ? await this.package(onto.id, onto.version)
      : await this.package(id, 'draft')
          .catch(() => this.package(id, 'installed'))
          .catch(() => null);
    if (ownDraft && onto && sent.has('theme.json') && themeOf(checkTheme(sent))?.id !== onto.id)
      throw new ConflictException('Keep the id of the new draft.');
    const old: Map<string, Uint8Array> = before ? await readPackage(before.bytes) : new Map();
    const css = onto && this.styled(old.get('theme.css'), sent.get('theme.css'), styles);
    const files = css ? new Map([...sent, ['theme.css', css] as const]) : sent;
    const kept = [...old].filter(([name]) => !files.has(name));
    const stays = (name: string) => onto !== undefined || name.startsWith('assets/');
    return {
      files: new Map([...kept.filter(([name]) => stays(name)), ...files]),
      gone: kept.flatMap(([name]) => (stays(name) ? [] : [name])),
    };
  }
}
