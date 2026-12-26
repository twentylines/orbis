import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, isMissing, readPrivateFile } from '@/common/read-private-file';
import { canonicalJson, sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { LoggerService } from '@/core/logger/logger.service';
import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { type CheckedFolder, checkFolder } from '@runtipi/common/schemas/theme/check';
import { assetTypes } from '@runtipi/common/schemas/theme/registry';
import { usedSource } from '@runtipi/common/schemas/theme/widget-names';
import { type WidgetSource, writtenKey } from '@runtipi/common/schemas/theme/widget-source';
import { widgetTypes } from '@runtipi/common/schemas/widget-preview';
import type { ApprovedWidget, WidgetApp, WidgetContent, WidgetEntry, WidgetReview, WidgetVersion } from '@runtipi/common/schemas/widgets';
import { type } from 'arktype';
import { type Secret, shortestSecret } from './own-source';
import { PlainFailure } from './shared-reading';
import { widgetIdSchema } from './widget-places.schema';

export type WidgetFiles = Record<string, Buffer>;
export const widgetFolderLimits = { files: 40, bytes: 4 * 1024 * 1024 } as const;
const maximumWidgets = 60;
const maximumStored = 16 * 1024 * 1024;
/** All of them together have to fit into a settings backup. */
const maximumTogether = 48 * 1024 * 1024;

const digestSchema = type(/^[a-f0-9]{64}$/);
const filesSchema = type({ '[string]': 'string' });
export const storedWidgetSchema = type({
  version: '1',
  'draft?': { files: filesSchema, digest: digestSchema, from: 'string <= 80', at: 'number' },
  'active?': {
    files: filesSchema,
    digest: digestSchema,
    at: 'number',
    'app?': 'string <= 200',
    /** Which installation of the app was approved, and the way to it. */
    'place?': 'string <= 200',
    'secret?': { salt: 'string', value: 'string' },
  },
});
export type StoredWidget = typeof storedWidgetSchema.infer;
type Stored = StoredWidget;
type Active = NonNullable<Stored['active']>;

/** An active widget with a source, and what Orbis needs to ask it. */
export type ApprovedSource = { id: string; approval: string; source: WidgetSource; app?: string; place?: string; secret?: () => Secret };

const isWidgetId = (id: string) => widgetIdSchema.allows(id);
const unpack = (files: Record<string, string>): WidgetFiles =>
  Object.fromEntries(Object.entries(files).map(([name, text]) => [name, Buffer.from(text, 'base64')]));
const pack = (files: WidgetFiles) => Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, bytes.toString('base64')]));

export const checkWidget = (files: WidgetFiles): CheckedFolder => checkFolder(new Map(Object.entries(files)));

/** A secret goes only where the person who entered it wanted it to go. */
type Target = { app?: string | undefined; place?: string | undefined };
const sameTarget = (left: WidgetSource | undefined, approved: Target | undefined, right: WidgetSource, chosen: Target) => {
  const target = (source: WidgetSource | undefined, { app, place }: Target = {}) =>
    canonicalJson([source?.address, source?.path, source?.secret?.header, source?.secret?.query, source?.secret?.before, app, place]);
  return target(left, approved) === target(right, chosen);
};

const widgetOf = ({ manifest }: CheckedFolder) => (manifest && 'sizes' in manifest ? manifest : null);
export function contentOf(checked: CheckedFolder): WidgetContent | null {
  const manifest = widgetOf(checked);
  return manifest && { manifest, nodes: checked.templates.widget ?? [], css: checked.css, types: widgetTypes(manifest), assets: checked.assets };
}
/** Only operators need to know where a widget asks. The files say it to them. */
const withoutAddress = (manifest: WidgetContent['manifest']) => {
  if (!manifest.source) return manifest;
  const { every, picks } = manifest.source;
  return { ...manifest, source: { every, values: {}, ...(picks && { picks }), lists: {} } };
};
const shownSource = (checked: CheckedFolder) => {
  const manifest = widgetOf(checked);
  return manifest?.source && usedSource(manifest.source, checked.templates.widget ?? [], manifest.attention);
};
/** Stands where the approval of a restored widget would be. No files have this digest. */
const unapproved = '0'.repeat(64);
const digests = new WeakMap<Record<string, string>, string>();
/** Always made from the files themselves. What is written beside them only says what was approved. */
export function digestOf(packed: Record<string, string>) {
  const known = digests.get(packed) ?? sha256Hex(canonicalJson(packed));
  digests.set(packed, known);
  return known;
}
/** One name for one approval. The same files can be approved again for another app. */
const approvalOf = ({ digest, at }: Pick<Active, 'digest' | 'at'>) => sha256Hex(`${digest} ${at}`);
const gone = ({ draft }: Pick<Stored, 'draft'> = {}) =>
  new NotFoundException(
    draft
      ? 'This widget waits as a draft. An operator can look at it on Home, under Edit Home and Add, and approve it.'
      : 'This widget was removed. Take it away here too, or add it again.',
  );

@Injectable()
export class WidgetLibraryService {
  private readonly writes = new KeyedQueue();
  private readonly checked = new Map<string, CheckedFolder>();
  private builtin?: Promise<Map<string, Pick<Active, 'files' | 'digest'>>>;

  constructor(
    private readonly config: ConfigurationService,
    private readonly encryption: EncryptionService,
    private readonly logger: LoggerService,
  ) {}

  private builtins() {
    this.builtin ??= (async () => {
      const folder = path.join(this.config.get('directories').appDir, 'assets', 'widgets');
      const found = new Map<string, Pick<Active, 'files' | 'digest'>>();
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const names = await fs.readdir(path.join(folder, entry.name));
        const files = pack(
          Object.fromEntries(await Promise.all(names.map(async (name) => [name, await fs.readFile(path.join(folder, entry.name, name))]))),
        );
        found.set(entry.name, { files, digest: digestOf(files) });
      }
      return found;
    })().catch((error) => {
      this.logger.error('The widgets of Orbis could not be read', error);
      this.builtin = undefined;
      return new Map();
    });
    return this.builtin;
  }

  private folder() {
    return path.join(this.config.get('directories').dataDir, 'state', 'widgets', 'own');
  }

  private file(id: string) {
    if (!isWidgetId(id)) throw new NotFoundException('There is no widget with this name.');
    return path.join(this.folder(), `${id}.json`);
  }

  private async load(id: string): Promise<Stored> {
    try {
      const found = await readPrivateFile(this.file(id), { maximum: maximumStored }).catch(absent);
      return found ? storedWidgetSchema.assert(JSON.parse(found.bytes.toString())) : { version: 1 };
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      this.logger.error(`The widget ${id} could not be read`, error);
      throw new ServiceUnavailableException(`The files of the widget "${id}" cannot be read. Remove it and add it again.`);
    }
  }

  private change(id: string, edit: (stored: Stored) => Stored | Promise<Stored>) {
    const file = this.file(id);
    return this.writes.run(id, async () => {
      const stored = await edit(await this.load(id));
      if (!stored.draft && !stored.active) return fs.rm(file, { force: true });
      await fs.mkdir(this.folder(), { recursive: true, mode: 0o700 });
      await writePrivateFile(file, JSON.stringify(stored));
    });
  }

  private async ids() {
    const names = await fs.readdir(this.folder()).catch((error) => {
      if (isMissing(error)) return [];
      throw error;
    });
    return names.flatMap((name) => (name.endsWith('.json') && isWidgetId(name.slice(0, -5)) ? [name.slice(0, -5)] : [])).sort();
  }

  private remember(digest: string, result: CheckedFolder) {
    this.checked.set(digest, result);
    const [oldest] = this.checked.size > maximumWidgets * 2 ? this.checked.keys() : [];
    if (oldest) this.checked.delete(oldest);
    return result;
  }

  /** Files are checked again whenever Orbis starts, because a newer Orbis may know other names. */
  private read({ files }: Pick<Active, 'files'>) {
    const digest = digestOf(files);
    return this.checked.get(digest) ?? this.remember(digest, checkWidget(unpack(files)));
  }

  /** Why a widget that was approved once may not run now. */
  private refusal(active: Pick<Active, 'files' | 'digest'>) {
    if (active.digest === unapproved)
      return 'This widget came from a settings backup and was not approved on this server yet. Open it with Edit, look at it and approve it.';
    if (digestOf(active.files) !== active.digest)
      return 'The files of this widget are not the ones that were approved. Open it with Edit, look at it and approve it again.';
    return this.read(active).ok ? undefined : 'This widget does not fit this version of Orbis. Open it with Edit to see why, and approve it again.';
  }

  private describe(version: Pick<Active, 'files' | 'digest' | 'secret'>): WidgetVersion {
    const manifest = widgetOf(this.read(version));
    const refusal = this.refusal(version);
    const label = version.secret ? undefined : manifest?.source?.secret?.label;
    const problem = refusal ?? (label && `It needs its "${label}" again. Open it with Edit and enter it.`);
    return { digest: digestOf(version.files), ok: !refusal, manifest: manifest && withoutAddress(manifest), ...(problem && { problem }) };
  }

  async list(drafts: boolean): Promise<WidgetEntry[]> {
    const own = await Promise.all(
      (await this.ids()).map(async (id): Promise<WidgetEntry> => {
        // One damaged file must not hide the others.
        const stored = await this.load(id).catch(() => null);
        if (!stored) return { id, damaged: true };
        const { active, draft } = stored;
        const written = draft && this.read(draft);
        return {
          id,
          ...(active ? { active: this.describe(active) } : {}),
          ...(drafts && written
            ? { draft: { digest: digestOf(draft.files), ok: written.ok, manifest: widgetOf(written), from: draft.from, at: draft.at } }
            : {}),
        };
      }),
    );
    return [
      ...[...(await this.builtins())].map(([id, version]) => ({ id, builtin: true as const, active: this.describe(version) })),
      ...own.filter(({ damaged, active, draft }) => damaged || active || draft),
    ];
  }

  private async version(id: string, version: 'draft' | 'active') {
    const builtin = version === 'active' ? (await this.builtins()).get(id) : undefined;
    if (builtin) return { ...builtin, at: 0 };
    const stored = await this.load(id);
    const found = stored[version];
    if (!found) throw gone(stored);
    return found;
  }

  async content(id: string): Promise<ApprovedWidget> {
    const active = await this.version(id, 'active');
    const refusal = this.refusal(active);
    const content = contentOf(this.read(active));
    if (refusal || !content) throw new ServiceUnavailableException(refusal ?? 'This widget cannot be read. Open it with Edit to see why.');
    return { ...content, manifest: withoutAddress(content.manifest), digest: active.digest, approval: approvalOf(active) };
  }

  /** One picture or font of exactly the files that `digest` names. */
  async asset(id: string, digest: string, name: string, drafts: boolean) {
    const builtin = (await this.builtins()).get(id);
    const { active, draft } = builtin ? { active: builtin } : await this.load(id);
    const usable = active && !this.refusal(active) ? active : undefined;
    const found = [usable, drafts ? draft : undefined].find((version) => version && digestOf(version.files) === digest);
    const kind = name.split('.').at(-1)?.toLowerCase() ?? '';
    const text = found && this.read(found).assets.includes(name) && Object.hasOwn(found.files, name) ? found.files[name] : undefined;
    if (text === undefined || !Object.hasOwn(assetTypes, kind)) throw gone();
    return { bytes: Buffer.from(text, 'base64'), type: assetTypes[kind as keyof typeof assetTypes] };
  }

  /** `apps` answers which installed apps have a name. */
  async review(id: string, apps: (name: string) => Promise<WidgetApp[]>): Promise<WidgetReview> {
    const { draft, active } = await this.load(id);
    if (!draft) throw new NotFoundException('This draft is no longer there.');
    const checked = this.read(draft);
    const source = shownSource(checked);
    const before = active && !this.refusal(active) ? shownSource(this.read(active)) : undefined;
    const approved = (choice: Target) => Boolean(source && sameTarget(before, active, source, choice));
    const found = source?.app ? (await apps(source.app)).sort((left, right) => Number(approved(right)) - Number(approved(left))) : undefined;
    const same = approved(found ? (found[0] ?? {}) : {});
    return {
      ok: checked.ok,
      messages: checked.messages,
      digest: digestOf(draft.files),
      from: draft.from,
      content: contentOf(checked),
      ...(source
        ? {
            source: {
              ...source,
              changed: !same,
              secretKept: same && Boolean(this.open(active)),
              ...(found ? { apps: found } : {}),
            },
          }
        : {}),
    };
  }

  /** The files as written, for the editor and for someone who wants to share them. Secrets are never part of them. */
  async files(id: string, version: 'draft' | 'active') {
    const { files } = await this.version(id, version);
    return { files: unpack(files), digest: digestOf(files) };
  }

  /** The pictures and fonts of the widget these files belong to. */
  async assetsLike(files: WidgetFiles): Promise<WidgetFiles> {
    const id = checkWidget(files).manifest?.id;
    const stored = id && isWidgetId(id) ? await this.load(id) : null;
    const before = (stored?.draft ?? stored?.active)?.files ?? {};
    return unpack(Object.fromEntries(Object.entries(before).filter(([name]) => name.startsWith('assets/'))));
  }

  /**
   * An AI writes over a draft only when it names the version it knows: `continues` one an AI wrote, `replaces` one a person wrote.
   * Nothing that somebody changed in between is lost that way, whoever it was.
   */
  async saveDraft(files: WidgetFiles, from: 'person' | 'ai', { replaces, continues }: { replaces?: string; continues?: string } = {}) {
    const names = Object.keys(files);
    const bytes = names.reduce((sum, name) => sum + (files[name]?.byteLength ?? 0), 0);
    if (names.length > widgetFolderLimits.files) throw new BadRequestException(`A widget holds at most ${widgetFolderLimits.files} files.`);
    if (bytes > widgetFolderLimits.bytes) throw new BadRequestException(`A widget is at most ${widgetFolderLimits.bytes / 1024 / 1024} MB.`);
    const result = checkWidget(files);
    const id = result.manifest?.id;
    // Without a usable name there is no place to keep it. Every other mistake can wait for the next edit.
    if (result.kind !== 'widget' || !id || !isWidgetId(id)) return { saved: false as const, messages: result.messages };
    if ((await this.builtins()).has(id)) throw new ConflictException(`"${id}" is a widget of Orbis. Give yours another id in widget.json.`);
    const ids = await this.ids();
    if (!ids.includes(id) && ids.length >= maximumWidgets)
      throw new ConflictException(`Orbis keeps up to ${maximumWidgets} widgets. Remove one first.`);
    const packed = pack(files);
    const digest = digestOf(packed);
    const others = await Promise.all(
      ids.map((other) =>
        other === id
          ? 0
          : fs.stat(this.file(other)).then(
              ({ size }) => size,
              () => 0,
            ),
      ),
    );
    if (others.reduce((sum, size) => sum + size, (bytes * 8) / 3) > maximumTogether)
      throw new ConflictException('Your widgets together take too much space. Use smaller pictures, or remove a widget first.');
    const key = writtenKey(files['widget.json']?.toString() ?? '');
    if (key)
      throw new BadRequestException(
        `Nothing was saved, because an address in widget.json holds a key or password under "${key}", and everybody who gets the files could read it. Take it out of the address and describe it with "secret". Orbis asks for it when the widget is approved.`,
      );
    this.remember(digest, result);
    await this.change(id, (stored) => {
      if (from === 'ai' && (stored.draft || replaces || continues)) {
        const now = stored.draft && digestOf(stored.draft.files);
        // The same files again, for example after an answer that got lost.
        if (now === digest) return stored;
        const byPerson = stored.draft?.from === 'person';
        const known = byPerson ? replaces : (continues ?? replaces);
        if (!now || (known && known !== now) || (byPerson && continues && !replaces))
          throw new ConflictException(
            now
              ? `The draft of "${id}" was changed${byPerson ? ' by a person' : ''} after you read it, so nothing was saved. Read it with get_widget and build on it.`
              : `The draft of "${id}" is no longer there: it was used or discarded. Nothing was saved. Look at list_widgets, then save without a digest.`,
          );
        if (!known)
          throw new ConflictException(
            byPerson
              ? `A person is working on a draft of "${id}". Read that draft first and send its digest as "replaces", or use another id.`
              : `There already is a draft of "${id}" that an AI wrote. Read it with get_widget and send its digest as "continues", or use another id.`,
          );
      }
      return { ...stored, draft: { files: packed, digest, from, at: Date.now() } };
    });
    return { saved: true as const, id, name: result.manifest?.name ?? id, digest, ok: result.ok, messages: result.messages };
  }

  /** Every widget that was made here. One that cannot be read is left out. */
  async stored() {
    const found = await Promise.all((await this.ids()).map(async (id) => [id, await this.load(id).catch(() => null)] as const));
    return new Map(found.flatMap(([id, stored]) => (stored ? [[id, stored] as const] : [])));
  }

  /**
   * What these widgets of a settings backup become here, each checked as if it were new. A backup cannot approve: a widget that
   * reads from an address stays approved only when this server approved the same files itself, and otherwise waits as a draft.
   */
  async restored(saved: readonly (readonly [id: string, stored: unknown])[]) {
    const here = await this.stored();
    const builtins = await this.builtins();
    const sizes = new Map([...here].map(([id, stored]) => [id, JSON.stringify(stored).length]));
    const widgets: [id: string, stored: StoredWidget][] = [];
    const notes = new Map<string, string[]>();
    const note = (text: string, id: string) => void notes.set(text, [...(notes.get(text) ?? []), id]);
    for (const [id, value] of saved) {
      if (builtins.has(id)) {
        note('Orbis has widgets with these names itself now, so yours were left out', id);
        continue;
      }
      const next = this.fitting(id, value, here.get(id));
      if (!next) {
        note('These widgets are damaged in the backup and were left out', id);
        continue;
      }
      const size = JSON.stringify(next).length;
      const together = [...sizes].reduce((sum, [other, bytes]) => (other === id ? sum : sum + bytes), size);
      if (size > maximumStored || together > maximumTogether || (!sizes.has(id) && sizes.size >= maximumWidgets)) {
        note('There was no room for these widgets', id);
        continue;
      }
      sizes.set(id, size);
      widgets.push([id, next]);
      const { active } = storedWidgetSchema.assert(value);
      if (active && (!next.active || this.refusal(next.active) || !this.sameFiles(next.active, active)))
        note(
          active.digest !== unapproved && this.refusal(active)
            ? 'These widgets do not fit this version of Orbis and are drafts now'
            : 'These widgets read from an address, so they wait until you approve them again on Home, under Edit Home and Add',
          id,
        );
    }
    return { widgets, notes: [...notes].map(([text, ids]) => `${text}: ${ids.join(', ')}`.slice(0, 399)).map((text) => `${text}.`) };
  }

  private sameFiles(left: Active | undefined, right: Active) {
    return left !== undefined && digestOf(left.files) === digestOf(right.files);
  }

  private fitting(id: string, value: unknown, here?: Stored): Stored | null {
    const saved = storedWidgetSchema(value);
    if (saved instanceof type.errors) return null;
    const named = (files: Record<string, string>) => {
      const checked = this.read({ files });
      const bytes = Object.values(files).reduce((sum, text) => sum + (text.length * 3) / 4, 0);
      const fits = Object.keys(files).length <= widgetFolderLimits.files && bytes <= widgetFolderLimits.bytes + widgetFolderLimits.files * 3;
      return fits && checked.kind === 'widget' && checked.manifest?.id === id ? checked : undefined;
    };
    const drafts = [here?.draft, saved.draft && named(saved.draft.files) ? saved.draft : undefined];
    let active: Active | undefined;
    if (saved.active && named(saved.active.files)) {
      const { files, digest, at } = saved.active;
      const known = here?.active && !this.refusal(here.active) && this.sameFiles(here.active, saved.active);
      if (known) active = here.active;
      else if (this.refusal(saved.active) || widgetOf(this.read(saved.active))?.source)
        if (saved.draft && drafts.includes(saved.draft)) active = here?.active ?? { files, digest: unapproved, at };
        else drafts.push({ files, digest: digestOf(files), from: 'person', at });
      else active = { files, digest, at };
    }
    active ??= here?.active;
    const [draft] = drafts.flatMap((entry) => (entry ? [entry] : [])).sort((left, right) => right.at - left.at);
    return active || draft
      ? { version: 1, ...(draft ? { draft: { ...draft, digest: digestOf(draft.files) } } : {}), ...(active ? { active } : {}) }
      : null;
  }

  discardDraft(id: string) {
    return this.change(id, ({ draft: _draft, ...stored }) => stored);
  }

  remove(id: string) {
    return this.writes.run(id, () => fs.rm(this.file(id), { force: true }));
  }

  /**
   * Makes a draft active. `digest` names exactly what the person looked at, so a draft that an AI changed meanwhile
   * does not slip through. Only from now on may Orbis ask the address of the widget.
   */
  async approve(id: string, digest: string, choice: Target & { secret?: string }, apps: (name: string) => Promise<WidgetApp[]>) {
    await this.change(id, async (stored) => {
      const { draft, active } = stored;
      if (!draft) throw new NotFoundException('This draft is no longer there.');
      if (digestOf(draft.files) !== digest) throw new ConflictException('This draft was changed meanwhile. Look at it again before you approve it.');
      const checked = this.read(draft);
      const manifest = widgetOf(checked);
      if (!checked.ok || !manifest) throw new BadRequestException('Correct the mistakes in this widget first.');
      const { source } = manifest;
      const chosen = source?.app ? (await apps(source.app)).find(({ app }) => app === choice.app) : undefined;
      if (source?.app && !chosen) throw new BadRequestException(`Choose the app "${source.app}" that this widget may ask. It has to be installed.`);
      if (chosen?.problem) throw new ConflictException(chosen.problem);
      if (chosen && chosen.place !== choice.place)
        throw new ConflictException(`${chosen.name} was changed or installed again meanwhile. Look at the draft again before you approve it.`);
      const target = chosen ? { app: chosen.app, place: chosen.place } : {};
      const before = active && !this.refusal(active) ? widgetOf(this.read(active))?.source : undefined;
      const kept = source && sameTarget(before, active, source, target) ? this.open(active) : undefined;
      if (choice.secret !== undefined && !/^[\x21-\x7e]{1,2000}$/.test(choice.secret))
        throw new BadRequestException(`"${source?.secret?.label ?? 'Secret'}" has spaces or characters that cannot be sent.`);
      if (source?.secret && choice.secret && choice.secret.length < shortestSecret)
        throw new BadRequestException(
          `"${source.secret.label}" needs at least ${shortestSecret} characters. Orbis hides it when an answer repeats it, and cannot tell a shorter one apart.`,
        );
      const entered = source?.secret ? choice.secret || kept : undefined;
      if (source?.secret && !entered) throw new BadRequestException(`Enter "${source.secret.label}" for this widget.`);
      const next = { files: draft.files, digest, at: Date.now(), ...target };
      return { version: 1, active: { ...next, ...(entered ? { secret: this.lock(next, entered) } : {}) } };
    });
  }

  /** The files, the app and its place are part of the key, so a secret opens for nothing but what the person approved. */
  private salt({ files, app, place }: Pick<Active, 'files' | 'app' | 'place'>, salt: string) {
    return `${salt}:${digestOf(files)}:${app ?? ''}:${place ?? ''}`;
  }

  private lock(active: Active, value: string) {
    const salt = randomBytes(16).toString('hex');
    return { salt, value: this.encryption.encrypt(value, this.salt(active, salt)) };
  }

  /** The key belongs to the server too, so a secret that came with the files of another one stays closed. */
  private open(active: Active | undefined) {
    try {
      return active?.secret && this.encryption.decrypt(active.secret.value, this.salt(active, active.secret.salt));
    } catch {
      return undefined;
    }
  }

  async source(id: string): Promise<ApprovedSource | null> {
    if ((await this.builtins()).has(id)) return null;
    const stored = await this.load(id);
    const { active } = stored;
    if (!active) throw gone(stored);
    const source = shownSource(this.read(active));
    if (!source) return null;
    const refusal = this.refusal(active);
    if (refusal) throw new ServiceUnavailableException(refusal);
    const { secret } = source;
    return {
      id,
      approval: approvalOf(active),
      source,
      ...(active.app ? { app: active.app } : {}),
      ...(active.place ? { place: active.place } : {}),
      ...(secret && {
        secret: () => {
          const value = this.open(active);
          if (!value)
            throw new PlainFailure(
              `This widget needs its "${secret.label}" again, because it is not on this server. On Home, choose Edit Home, Add, Manage widgets, open this widget with Edit and enter it.`,
            );
          return { ...secret, value };
        },
      }),
    };
  }
}
