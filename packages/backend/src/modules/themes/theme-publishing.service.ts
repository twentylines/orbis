import { ThemeGithub } from './theme-github';
import { ThemeHandoffs } from './theme-handoffs';
import { githubRepository, submissionSize, attachmentLimit, tooLarge } from './theme-submission';
import type { ThemeDelivery } from '@runtipi/common/schemas/theme/publishing';
import { KeyedQueue } from '@/common/keyed-queue';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { syncDirectory } from '@/common/sync-directory';
import { canonicalJson, SHA256, sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { type } from 'arktype';
import { generateKeyPairSync, type KeyObject, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findPersonal, type Personal, publicFiles } from './public-files';
import { ThemeCatalogueService } from './theme-catalogue.service';
import { type Catalogue, type Entry, reasonFor } from './theme-catalogue-schema';
import { checkTheme, themeOf } from './theme-check';
import { INBOX, LIST, post, refusalFor, waitingFrom } from './theme-desk';
import { ThemeDraftsService, type Version } from './theme-drafts.service';
import { readPackage, writePackage } from './theme-files';
import { pageOf } from './theme-page';
import { maximumThemes, themeIdSchema } from './theme-schemas';
import { notesSchema, PUBLISHER, publicKeyText, readPublisher, writeLetter } from './theme-publication';
import { filesUrl, RefusedTheme } from './theme-store.service';

const stays = 'Sounds and pictures you chose for yourself are never part of a theme. They stay on this server.';
const lostKey =
  'Orbis cannot read the key that proves your published themes are yours. Restore it from a settings backup, or start with a new key. With a new key you cannot update what is already public.';

const REQUESTS = 'requests.json';
const requestSchema = type({
  'requestId?': 'string.uuid',
  id: themeIdSchema,
  name: 'string <= 60',
  version: 'string <= 60',
  notes: notesSchema,
  digest: SHA256,
  /** The AI app that asked. */
  by: 'string <= 60',
  at: 'number.integer > 0',
}).onUndeclaredKey('reject');
type AskedFor = typeof requestSchema.infer;
const forLogin = (digest: string, login: string | null) => (login ? sha256Hex(canonicalJson({ digest, login })) : digest);
const approvalFor = (request: AskedFor, digest: string) => sha256Hex(canonicalJson({ requestId: request.requestId ?? request.at, digest }));
const requestsSchema = type({ version: '1', requests: requestSchema.array().atMostLength(maximumThemes) }).onUndeclaredKey('reject');

type Wish = { version: Version; notes?: string | undefined };
export type Consent = { digest: string; personal?: boolean | undefined };

/** Makes a theme public when somebody asks for it: first exactly what would be public, then the same thing signed and sent. */
@Injectable()
export class ThemePublishingService {
  private readonly queue = new KeyedQueue();
  private readonly github: ThemeGithub;

  constructor(
    private readonly config: ConfigurationService,
    private readonly drafts: ThemeDraftsService,
    private readonly catalogue: ThemeCatalogueService,
    private readonly logger: LoggerService,
  ) {
    this.github = new ThemeGithub(config, catalogue.source ? githubRepository(catalogue.source.url) : null);
  }

  connection(owner: number) {
    return this.github.state(owner);
  }

  connect(owner: number, session: string) {
    return this.queue.run('publishing', () => this.github.connect(owner, session));
  }

  poll(owner: number, session: string) {
    return this.queue.run('publishing', () => this.github.poll(owner, session));
  }

  disconnect() {
    return this.queue.run('publishing', () => this.github.disconnect());
  }

  private get file() {
    return path.join(this.config.get('directories').dataDir, 'state', 'themes', PUBLISHER);
  }

  private async key(): Promise<KeyObject | null> {
    const found = await readPrivateFile(this.file, { maximum: 4096 }).catch(absent);
    try {
      return found && readPublisher(found.bytes.toString());
    } catch (error) {
      this.logger.error('The publisher key is damaged', error);
      throw new ServiceUnavailableException(lostKey);
    }
  }

  private async createKey() {
    const { privateKey } = generateKeyPairSync('ed25519');
    const directory = path.dirname(this.file);
    if (await fs.mkdir(directory, { recursive: true, mode: 0o700 })) await syncDirectory(path.dirname(directory));
    const key = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
    await writePrivateFile(this.file, `${JSON.stringify({ version: 1, key })}\n`, { exclusive: true });
    return privateKey;
  }

  /** Only for a key that cannot be read. The old file stays, in case somebody can still save it. */
  async replaceKey() {
    return this.queue.run('publishing', async () => {
      const readable = await this.key().then(
        () => true,
        () => false,
      );
      if (readable) throw new ConflictException('The key of this server works, so it stays.');
      await fs.rename(this.file, `${this.file}.${Date.now()}`);
      await this.createKey();
    });
  }

  private async desk() {
    const { source } = this.catalogue;
    if (!source) return { desk: null, reason: this.catalogue.problem ?? 'This server has no theme store.' };
    const repository = githubRepository(source.url);
    if (repository) return { desk: { repository, folder: null, keyText: source.keyText }, reason: null };
    const list = source.url.protocol === 'file:' ? fileURLToPath(source.url) : '';
    const folder = path.dirname(list);
    const inbox = path.basename(list) === LIST ? await fs.stat(path.join(folder, INBOX)).catch(absent) : null;
    return inbox?.isDirectory()
      ? { desk: { repository: null, folder, keyText: source.keyText }, reason: null }
      : { desk: null, reason: 'This theme store does not take themes from Orbis yet.' };
  }

  private handoffs({ repository, keyText }: { repository: string; keyText: string }, publisher: string, owner?: number) {
    return new ThemeHandoffs(
      path.join(path.dirname(this.file), 'submissions'),
      repository,
      keyText,
      publisher,
      owner ? () => this.github.account(owner) : undefined,
    );
  }

  async download(digest: string) {
    const { desk } = await this.desk();
    const key = await this.key();
    if (!desk?.repository || !key) throw new NotFoundException();
    return this.handoffs(desk, publicKeyText(key)).download(digest);
  }

  private async open() {
    const { desk, reason } = await this.desk();
    if (!desk) throw new ConflictException(reason);
    const known = await this.catalogue.latest({ afresh: true });
    if (!known || this.catalogue.problem) throw new ServiceUnavailableException(this.catalogue.problem ?? 'The theme store cannot be read.');
    return { desk, known };
  }

  /** What this server made public. */
  async list(owner?: number) {
    const { desk, reason } = await this.desk();
    const key = await this.key().catch(() => 'damaged' as const);
    const known = desk ? await this.catalogue.latest() : undefined;
    const own = key && key !== 'damaged' ? publicKeyText(key) : null;
    return {
      available: Boolean(desk),
      github: Boolean(desk?.repository),
      problem: key === 'damaged' ? lostKey : reason,
      damagedKey: key === 'damaged',
      /** On its way: the store has not looked at it yet. */
      sent:
        desk && own
          ? desk.repository !== null
            ? await this.queue.run('publishing', () => this.handoffs(desk, own, owner).waiting(known))
            : await waitingFrom(desk.folder, own)
          : [],
      waiting: (await this.requests()).map(({ digest: _digest, requestId: _requestId, ...request }) => request),
      themes: (known?.themes ?? [])
        .filter((entry) => own !== null && entry.publisher?.key === own)
        .map((entry) => ({ id: entry.id, name: entry.name, versions: known ? historyOf(known, entry) : [] })),
    };
  }

  /** Everything somebody has to see before a theme goes public. Nothing leaves the server for it. */
  async prepare(id: string, wish: Wish, username: string, owner?: number) {
    const { known } = await this.open();
    const { bytes: _bytes, statement: _statement, ...prepared } = await this.pack(id, wish, username, known, owner);
    return prepared;
  }

  async preview(id: string, wish: Wish, username: string, owner: number) {
    const { desk, reason } = await this.desk();
    if (!desk) throw new ConflictException(reason);
    const { bytes: _bytes, statement: _statement, ...prepared } = await this.pack(id, wish, username, undefined, owner);
    return prepared;
  }

  private async pack(id: string, { version, notes }: Wish, username: string, known: Catalogue | undefined, owner?: number) {
    const from = await this.drafts.package(id, version);
    const sent = await readPackage(from.bytes);
    const before = checkTheme(sent);
    const manifest = themeOf(before);
    if (!before.ok || !manifest) throw new RefusedTheme(before.messages);
    const { domain, localDomain } = this.config.get('userSettings');
    const said = manifest.author?.name.toLowerCase();
    const personal: Personal[] = [
      { what: 'the name of your account', text: username },
      { what: 'the address of your server', text: domain === 'example.com' ? '' : (domain ?? '') },
      { what: 'the address of your server', text: localDomain ?? '' },
    ].filter(({ text }) => text.toLowerCase() !== said);
    const { files, left, cleaned, found } = publicFiles(sent, before, personal);
    const checked = checkTheme(files);
    if (!checked.ok) throw new RefusedTheme(checked.messages);
    const page = pageOf(files, checked);
    const { bytes } = writePackage(files);
    const news = (notes ?? page.changes.find((change) => change.version === page.version)?.notes ?? '').trim();
    const key = await this.key();
    const entry = known?.themes.find((theme) => theme.id === id);
    const refusal = known && refusalFor(known, id, page.version, key && publicKeyText(key));
    const source = this.catalogue.source;
    const github = !!source && !!githubRepository(source.url);
    const login = github && owner ? (await this.connection(owner)).login : null;
    const statement = {
      action: 'publish' as const,
      store: source?.keyText ?? '',
      id,
      version: page.version,
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
      notes: news,
    };
    const problems = [
      ...(github && submissionSize(statement) > attachmentLimit ? [tooLarge] : []),
      ...(refusal ? [refusal] : []),
      ...(page.about.publisher ? [] : ['Say who made it. Add "author" to theme.json.']),
      ...(page.about.licence ? [] : ['Say what others may do with it. Add "licence" to theme.json, for example "CC-BY-4.0" or "MIT".']),
    ];
    const hints = [
      ...(page.screenshots.length ? [] : ['It has no pictures, so its page in the store shows none. Add them as "screenshots" in theme.json.']),
      ...(page.about.description ? [] : ['It has no description. Add "description" to theme.json.']),
      ...(entry && !news ? ['Nothing says what is new in this version.'] : []),
    ];
    return {
      bytes,
      statement,
      github,
      login,
      sourceDigest: from.digest,
      id,
      name: page.name,
      version: page.version,
      previous: entry && known ? (historyOf(known, entry)[0]?.version ?? null) : null,
      ...page.about,
      notes: news,
      api: page.api,
      engine: page.engine ?? null,
      contents: page.contents,
      size: bytes.length,
      files: [...files].map(([name, contents]) => ({ name, bytes: contents.byteLength })),
      icon: page.icon ? filesUrl(from.digest, page.icon) : null,
      pictures: page.screenshots.map((file) => filesUrl(from.digest, file)),
      left,
      cleaned,
      stays,
      found: findPersonal('notes', Buffer.from(news), personal, found),
      problems,
      hints,
      digest: forLogin(
        sha256Hex(canonicalJson({ purpose: 'publish', package: statement.sha256, notes: news, store: this.catalogue.source?.keyText })),
        login,
      ),
    };
  }

  /** Sends exactly what `digest` names, so nothing goes public that nobody has seen. */
  async publish(id: string, wish: Wish, { digest, personal }: Consent, username: string, owner?: number) {
    return this.queue.run('publishing', async () => {
      const { desk, known } = await this.open();
      const { bytes, statement, ...prepared } = await this.pack(id, wish, username, known, owner);
      const requests = await this.requests();
      const request = requests.find((entry) => entry.id === id);
      if (prepared.digest !== digest && (!request || wish.version !== 'installed' || digest !== approvalFor(request, prepared.digest)))
        throw new ConflictException('This theme or request was changed meanwhile. Look at it again before you publish it.');
      const [problem] = prepared.problems;
      if (problem) throw new ConflictException(`${prepared.name} cannot be published yet. ${problem}`);
      const [first] = prepared.found;
      if (first && !personal && first.file.toLowerCase().endsWith('.ogg'))
        throw new ConflictException('Ogg sounds may contain private comments. Remove them or confirm they may be public.');
      if (first && !personal)
        throw new ConflictException(
          `${prepared.name} holds ${first.what} in ${first.file}, line ${first.line}. Take it out, or confirm that it may be public.`,
        );
      const existing = await this.key();
      const key = existing ?? (await this.createKey());
      const { version } = prepared;
      const letter = writeLetter(statement, key);
      const delivery: ThemeDelivery =
        desk.repository !== null
          ? await this.handoffs(desk, publicKeyText(key), owner).save({ action: 'publish', id, versions: [version] }, letter, bytes)
          : await this.send(desk.folder, letter, `${prepared.name} was not sent.`, bytes);
      if (request) await this.writeRequests(requests.filter((entry) => entry.id !== id));
      return {
        ...delivery,
        sent: !delivery.problem || !!delivery.submission,
        id,
        name: prepared.name,
        version,
        // Losing the key means that nobody can ever update the theme again.
        next: existing ? null : 'Make a settings backup now. It holds the key you need to update this theme from another server.',
      };
    });
  }

  /** An AI app only ever asks. The theme has to be one that a person installed, and nothing is sent. */
  async ask(id: string, notes: string | undefined, username: string, by: string) {
    return this.queue.run('publishing', async () => {
      const { known } = await this.open();
      const prepared = await this.pack(id, { version: 'installed', notes }, username, known);
      const [problem] = prepared.problems;
      if (problem) throw new ConflictException(`${prepared.name} cannot be published yet. ${problem}`);
      const { name, version, digest, found, hints, left, cleaned } = prepared;
      const others = (await this.requests()).filter((entry) => entry.id !== id);
      if (others.length >= maximumThemes)
        throw new ConflictException('Too many themes wait for a yes already. A person has to decide about them first.');
      await this.writeRequests([
        ...others,
        { requestId: randomUUID(), id, name, version, notes: prepared.notes, digest, by: by.slice(0, 60), at: Date.now() },
      ]);
      return { waiting: true, id, name, version, notes: prepared.notes, found, hints, left, cleaned };
    });
  }

  /** What a person looks at before the yes: the theme as it is now, not as it was when the app asked. */
  async asked(id: string, username: string, owner?: number) {
    const request = (await this.requests()).find((entry) => entry.id === id);
    if (!request) throw new NotFoundException('Nobody asks to publish this theme any more.');
    const prepared = await this.prepare(id, { version: 'installed', notes: request.notes }, username, owner);
    return {
      ...prepared,
      digest: approvalFor(request, prepared.digest),
      by: request.by,
      at: request.at,
      changed: prepared.digest !== forLogin(request.digest, prepared.login),
    };
  }

  async decline(id: string) {
    await this.queue.run('publishing', () => this.forget(id));
  }

  private get requestsFile() {
    return path.join(path.dirname(this.file), REQUESTS);
  }

  /** They are only questions, so a list that cannot be read is an empty one. */
  private async requests(): Promise<AskedFor[]> {
    try {
      const found = await readPrivateFile(this.requestsFile, { maximum: 256 * 1024 }).catch(absent);
      return found ? requestsSchema.assert(JSON.parse(found.bytes.toString())).requests : [];
    } catch (error) {
      this.logger.warn('The requests to publish themes cannot be read, so they are gone', error);
      return [];
    }
  }

  private writeRequests(requests: AskedFor[]) {
    return writePrivateFile(this.requestsFile, `${JSON.stringify({ version: 1, requests })}\n`);
  }

  private async forget(id: string) {
    const requests = await this.requests();
    if (requests.some((entry) => entry.id === id)) await this.writeRequests(requests.filter((entry) => entry.id !== id));
  }

  /** Without versions all of them. A later version with a higher number can still be published. */
  async withdraw(id: string, reason: string, versions?: string[], owner?: number) {
    return this.queue.run('publishing', async () => {
      const { desk, known } = await this.open();
      const key = await this.key();
      const entry = known.themes.find((theme) => theme.id === id);
      if (!key || !entry || entry.publisher?.key !== publicKeyText(key))
        throw new NotFoundException('This server did not publish a theme with this id.');
      const open = historyOf(known, entry).flatMap(({ version, withdrawn }) => (withdrawn ? [] : [version]));
      const wanted = versions?.length ? [...new Set(versions)] : open;
      const unknown = wanted.find((version) => !open.includes(version));
      if (unknown || !wanted.length)
        throw new ConflictException(unknown ? `Version ${unknown} is not public.` : 'All versions are withdrawn already.');
      const statement = { action: 'withdraw' as const, store: desk.keyText, id, versions: wanted, reason };
      const letter = writeLetter(statement, key);
      const delivery: ThemeDelivery =
        desk.repository !== null
          ? await this.handoffs(desk, publicKeyText(key), owner).save({ action: 'withdraw', id, versions: wanted }, letter)
          : await this.send(desk.folder, letter, `${entry.name} was not withdrawn.`);
      return { ...delivery, sent: !delivery.problem || !!delivery.submission, versions: wanted };
    });
  }

  private async send(folder: string, letter: string, failed: string, bytes?: Buffer) {
    await post(folder, letter, bytes).catch((error) => {
      this.logger.error('Nothing could be sent to the theme store', error);
      throw new ServiceUnavailableException(`${failed} The theme store had a problem. Try again later.`);
    });
    return {};
  }
}

const historyOf = (known: Catalogue, { id, versions }: Entry) =>
  versions.map(({ version, date, notes = '' }) => ({ version, date, notes, withdrawn: reasonFor(known, id, version) ?? null })).reverse();
