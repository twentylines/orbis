import { backupMaintenanceCount, enterBackupMutation } from '@/common/backup-maintenance';
import { absent, readPrivateFile } from '@/common/read-private-file';
import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { compareVersions } from '@runtipi/common/schemas/theme/version';
import { createSearchMatcher } from '@runtipi/common/search';
import type { KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { type Catalogue, type Entry, maximumCatalogue, openCatalogue, reasonFor, type Release, type StorePicture } from './theme-catalogue-schema';
import { fits, isUsable } from './theme-fits';
import { PackageProblem, readPackage } from './theme-files';
import { pictureOf } from './theme-pictures';
import { readPublicKey } from './theme-publication';
import { type InstalledTheme, sameOrigin } from './theme-schemas';
import { RefusedTheme, ThemeStoreService } from './theme-store.service';

const defaultAddress = 'https://raw.githubusercontent.com/twentylines/orbis-themes/main/catalogue.json';
const defaultKey = 'GVFUg6wShycTDKSML583/oSGNEqhEqgGAgikVFS63S4=';
const freshFor = 5 * 60_000;
const lookEvery = 12 * 60 * 60_000;
/** Whoever already sees the last list does not wait longer than this for a newer one. */
const patience = 4000;
/** Pictures are kept so that the pages of themes look the same without the internet. */
const maximumKept = 64 * 1024 * 1024;

class StoreProblem extends Error {}
class Busy extends StoreProblem {}
const unreachable = 'The theme store cannot be reached.';

@Injectable()
export class ThemeCatalogueService implements OnApplicationBootstrap, OnModuleDestroy {
  private known?: Catalogue;
  readonly source: Source | null = null;
  problem: string | null = null;
  private readAt = 0;
  private reading?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private readonly fetching = new Map<string, Promise<StoredPicture | null>>();

  constructor(
    private readonly config: ConfigurationService,
    private readonly store: ThemeStoreService,
    private readonly logger: LoggerService,
  ) {
    try {
      this.source = readSource(process.env.ORBIS_THEME_CATALOGUE, process.env.ORBIS_THEME_CATALOGUE_KEY);
    } catch (error) {
      this.problem = `The theme store is off. ${error instanceof StoreProblem ? error.message : 'Its settings cannot be read.'}`;
      this.logger.warn(this.problem);
    }
  }

  onApplicationBootstrap() {
    if (!this.source) return;
    this.timer = setInterval(() => void this.refresh(), lookEvery);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private place(...names: string[]) {
    return path.join(this.config.get('directories').dataDir, 'state', 'themes', 'store', ...names);
  }

  private async keep(name: string, contents: string | Uint8Array) {
    const file = this.place(name);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writePrivateFile(file, contents);
  }

  /** The newest list, or the last one if the store takes long or cannot be reached. */
  async latest({ afresh = false } = {}): Promise<Catalogue | undefined> {
    if (afresh) this.readAt = 0;
    const refreshed = this.refresh();
    if (this.known) {
      const waiting = new AbortController();
      await Promise.race([refreshed, setTimeout(patience, undefined, { signal: waiting.signal }).catch(() => undefined)]);
      waiting.abort();
    } else await refreshed;
    return this.known;
  }

  /** What was read last stays there over a restart without the internet. It proves itself again. */
  private async remember({ key, keyText }: Source) {
    try {
      const found = await readPrivateFile(this.place('catalogue.json'), { maximum: maximumCatalogue }).catch(absent);
      if (!found) return;
      const catalogue = readCatalogue(found.bytes, key);
      const known = await this.store.installed();
      const record = known.state === 'unknown' ? undefined : known.record.stores.find((store) => store.key === keyText);
      if (catalogue.issue >= (record?.issue ?? 0)) this.known ??= catalogue;
    } catch (error) {
      this.logger.warn('The last theme catalogue cannot be used again', error);
    }
  }

  private async refresh() {
    if (!this.source || Date.now() - this.readAt < freshFor) return;
    if (!this.known) await this.remember(this.source);
    this.reading ??= this.read(this.source)
      .then(
        () => {
          this.problem = null;
          this.readAt = Date.now();
        },
        (error) => {
          this.problem = error instanceof StoreProblem ? error.message : unreachable;
          this.logger.warn('The theme catalogue could not be read. The last one stays.', error);
        },
      )
      .finally(() => {
        this.reading = undefined;
      });
    await this.reading;
  }

  private async read({ url, key, keyText }: Source) {
    const bytes = await download(url, maximumCatalogue, patience);
    if (!this.known && url.href === defaultAddress && emptyList(bytes)) return;
    const catalogue = readCatalogue(bytes, key);
    const heeded = await this.changing('theme catalogue', async () => {
      if (!(await this.store.heed({ key: keyText, issue: catalogue.issue, withdrawn: catalogue.withdrawn }))) return false;
      await this.keep('catalogue.json', bytes).catch((error) => this.logger.warn('The theme catalogue could not be kept', error));
      return true;
    });
    if (!heeded) throw new StoreProblem('The theme store answered with an older list than before, so it is not used.');
    this.known = catalogue;
  }

  /** A download may take long, so a reset or restore only ever waits for what is written. */
  private async changing<T>(operation: string, work: () => Promise<T>): Promise<T> {
    const release = enterBackupMutation(operation);
    if (!release) throw new Busy('Orbis is finishing something. Nothing was changed. Try again shortly.');
    try {
      return await work();
    } finally {
      release();
    }
  }

  private judge(entry: Entry, release: Release) {
    return { ...fits(release), withdrawn: (this.known && reasonFor(this.known, entry.id, release.version)) ?? null };
  }

  /** The newest version for this Orbis, or why there is none. */
  private offer(entry: Entry): { newest: Release } | { problem: string } {
    const judged = newestFirst(entry).map((release) => ({ release, ...this.judge(entry, release) }));
    const usable = judged.filter(({ state }) => isUsable(state));
    const newest = usable.find(({ withdrawn }) => withdrawn === null)?.release;
    if (newest) return { newest };
    const [first] = usable;
    return { problem: first ? `It was withdrawn: ${first.withdrawn}` : (judged[0]?.reasons[0] ?? 'It cannot be used here.') };
  }

  private supplies(entry: Entry, installed: InstalledTheme) {
    return !!this.source && sameOrigin(installed.origin, { store: this.source.keyText, publisher: entry.publisher?.key ?? null });
  }

  private card(entry: Entry, installed?: InstalledTheme) {
    const { id, name, publisher, licence, description, category, keywords = [], icon } = entry;
    const offer =
      installed?.source === 'catalogue' && !this.supplies(entry, installed)
        ? { problem: 'The installed copy comes from a different or unknown store or publisher. Remove it first if you want to switch.' }
        : this.offer(entry);
    const newest = 'newest' in offer ? offer.newest : null;
    return {
      id,
      name,
      author: publisher?.name ?? null,
      publisher: publisher ? { name: publisher.name, url: publisher.url ?? null } : null,
      licence: licence ?? null,
      description: description ?? '',
      category: category ?? null,
      keywords,
      icon: icon ? pictureAddress(id, icon) : null,
      screenshots: entry.pictures?.slice(0, 1).map((picture) => pictureAddress(id, picture)) ?? [],
      installed: installed?.version ?? null,
      newest: newest && this.version(entry, newest),
      problem: 'problem' in offer ? offer.problem : null,
    };
  }

  private version(entry: Entry, release: Release) {
    const { version, date, notes = '', engine = null, package: pack } = release;
    return {
      version,
      date,
      notes,
      engine: engine ?? `${release.api}.0`,
      orbis: release.orbis,
      sha256: pack.sha256,
      bytes: pack.bytes,
      ...this.judge(entry, release),
    };
  }

  async list({ search = '', category, afresh }: { search?: string; category?: string; afresh?: boolean } = {}) {
    if (!this.source) return { available: false, problem: this.problem, categories: [], themes: [] };
    await this.latest({ afresh });
    const installed = new Map((await this.store.installed()).themes.map((theme) => [theme.id, theme]));
    const all = (this.known?.themes ?? []).filter(({ kind }) => kind === 'theme');
    const match = createSearchMatcher(search);
    const themes = all
      .filter((entry) => !category || entry.category === category)
      .map((entry) => {
        const words = [entry.description, entry.category, ...(entry.keywords ?? []), entry.publisher?.name, entry.id];
        return { entry, score: match(entry.name, words.filter(Boolean).join(' ')) };
      })
      .filter(({ score }) => score > 0)
      .sort((a, b) => (search.trim() ? b.score - a.score : 0) || a.entry.name.localeCompare(b.entry.name))
      .map(({ entry }) => this.card(entry, installed.get(entry.id)));
    const categories = [...new Set(all.flatMap((entry) => entry.category ?? []))].sort((a, b) => a.localeCompare(b));
    return { available: true, problem: this.problem, categories, themes };
  }

  private async entry(id: string) {
    if (!this.source) throw this.problem ? new ServiceUnavailableException(this.problem) : new NotFoundException('There is no theme store.');
    await this.latest();
    if (!this.known) throw new ServiceUnavailableException(this.problem ?? unreachable);
    const entry = this.known.themes.find((theme) => theme.id === id && theme.kind === 'theme');
    if (!entry) throw new NotFoundException('The theme store does not have this theme.');
    return { entry, source: this.source };
  }

  /** Everything the page of one theme shows. */
  async details(id: string) {
    const { entry } = await this.entry(id);
    const { about = '', website = null, source = null, pictures = [], contents = null } = entry;
    const installed = (await this.store.installed()).themes.find((theme) => theme.id === id);
    return {
      ...this.card(entry, installed),
      about,
      website,
      source,
      contents,
      pictures: pictures.map((picture) => ({ url: pictureAddress(id, picture), width: picture.width, height: picture.height })),
      versions: newestFirst(entry).map((release) => this.version(entry, release)),
    };
  }

  /** The browser never asks the store itself, so the store learns nothing about who looks at what. */
  async picture(id: string, sha256: string): Promise<StoredPicture | null> {
    if (!this.known && this.source) await this.latest();
    const entry = this.known?.themes.find((theme) => theme.id === id);
    const picture = [entry?.icon, ...(entry?.pictures ?? [])].find((one) => one?.sha256 === sha256);
    if (!picture) return null;
    const under = this.fetching.get(sha256) ?? this.readPicture(picture).finally(() => this.fetching.delete(sha256));
    this.fetching.set(sha256, under);
    return under;
  }

  private async readPicture(picture: StorePicture): Promise<StoredPicture | null> {
    const file = this.place('pictures', picture.sha256);
    const kept = await readPrivateFile(file, { maximum: picture.bytes }).catch(() => null);
    const own = kept && sha256Hex(kept.bytes) === picture.sha256 ? kept.bytes : null;
    if (own) await fs.utimes(file, new Date(), new Date()).catch(() => undefined);
    const bytes =
      own ??
      (await download(insideStore(this.source?.url, picture.url), picture.bytes).catch((error) => {
        this.logger.warn('A picture of the theme store could not be loaded', error);
        return null;
      }));
    const seen = bytes && sha256Hex(bytes) === picture.sha256 ? pictureOf(bytes) : null;
    if (!bytes || !seen) return null;
    if (!own)
      await this.changing('theme store picture', async () => {
        await this.keep(`pictures/${picture.sha256}`, bytes);
        await this.sweepPictures();
      }).catch((error) => this.logger.debug('A picture of the theme store was not kept', error));
    return { bytes, type: seen.type };
  }

  private async sweepPictures() {
    const names = await fs.readdir(this.place('pictures'));
    const files = await Promise.all(names.map(async (name) => ({ name, info: await fs.stat(this.place('pictures', name)) })));
    let total = 0;
    for (const { name, info } of files.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs)) {
      total += info.size;
      if (total > maximumKept) await fs.rm(this.place('pictures', name), { force: true });
    }
  }

  /** Never asks the store itself, so a list of themes is there at once. */
  updateFor(installed?: InstalledTheme) {
    if (!installed) return null;
    const { id, version } = installed;
    const entry = this.known?.themes.find((theme) => theme.id === id && theme.kind === 'theme');
    if (!entry || !this.supplies(entry, installed)) return null;
    const offer = this.offer(entry);
    if (!('newest' in offer) || compareVersions(offer.newest.version, version) <= 0) return null;
    return { version: offer.newest.version, sha256: offer.newest.package.sha256, notes: offer.newest.notes ?? '' };
  }

  /** The download may outlast a reset or the session that asked for it, so `confirm` is asked right before anything is stored. */
  async install(id: string, wanted: { version: string; sha256: string }, confirm: () => Promise<unknown> = async () => undefined) {
    const begun = backupMaintenanceCount();
    const { entry, source } = await this.entry(id);
    const checkOffer = () => {
      const current = this.known?.themes.find((theme) => theme.kind === 'theme' && theme.id === id);
      const offer = current && this.offer(current);
      if (offer && 'problem' in offer) throw new ConflictException(`${entry.name} cannot be installed. ${offer.problem}`);
      if (
        current?.publisher?.key !== entry.publisher?.key ||
        !offer ||
        offer.newest.version !== wanted.version ||
        offer.newest.package.sha256 !== wanted.sha256
      )
        throw new ConflictException('The theme store offer changed. Review the current version before installing it.');
      return offer.newest;
    };
    const newest = checkOffer();
    let bytes: Buffer;
    try {
      bytes = await download(insideStore(source.url, newest.package.url), newest.package.bytes);
    } catch (error) {
      this.logger.warn(`The theme ${id} could not be downloaded`, error);
      throw new ServiceUnavailableException(`${entry.name} could not be downloaded. Nothing was changed. Try again later.`);
    }
    if (bytes.length !== newest.package.bytes || sha256Hex(bytes) !== newest.package.sha256)
      throw new ConflictException(`The download of ${entry.name} is not what the store announced. Nothing was changed. Try again later.`);
    const files = await readPackage(bytes).catch((error) => {
      throw error instanceof PackageProblem ? new RefusedTheme(error.findings) : error;
    });
    const store = async () => {
      if (backupMaintenanceCount() !== begun)
        throw new ConflictException(`Orbis was reset or restored meanwhile, so ${entry.name} was not installed.`);
      await confirm();
      checkOffer();
      return this.store.install(files, 'catalogue', {
        expected: { id, version: newest.version, origin: { store: source.keyText, publisher: entry.publisher?.key ?? null } },
      });
    };
    return this.changing('theme from the store', store).catch((error) => {
      throw error instanceof Busy ? new ServiceUnavailableException(error.message) : error;
    });
  }
}

type StoredPicture = { bytes: Buffer; type: string };
const pictureAddress = (id: string, { sha256 }: StorePicture) => `/api/themes/catalogue/${id}/pictures/${sha256}`;
const newestFirst = ({ versions }: Entry) => [...versions].sort((left, right) => compareVersions(right.version, left.version));

function readCatalogue(bytes: Buffer, key: KeyObject): Catalogue {
  let catalogue: Catalogue | null;
  try {
    catalogue = openCatalogue(bytes, key);
  } catch {
    throw new StoreProblem('Orbis cannot read this theme list.');
  }
  if (!catalogue) throw new StoreProblem('The theme store could not prove this list is genuine.');
  return catalogue;
}

type Source = { url: URL; key: KeyObject; keyText: string };

function readSource(address: string | undefined, keyText: string | undefined): Source | null {
  if (address === undefined && keyText === undefined) return readSource(defaultAddress, defaultKey);
  if (!keyText && (address === 'off' || !address)) return null;
  if (!address || !keyText) throw new StoreProblem('ORBIS_THEME_CATALOGUE and ORBIS_THEME_CATALOGUE_KEY are only used together.');
  const url = URL.parse(address);
  if (!url || !isAllowed(url)) throw new StoreProblem('ORBIS_THEME_CATALOGUE has to be an address that starts with https:// or file://.');
  const key = readPublicKey(keyText);
  if (!key) throw new StoreProblem('ORBIS_THEME_CATALOGUE_KEY is not a public key.');
  return { url, key, keyText };
}

const isAllowed = (url: URL) =>
  url.protocol === 'https:' || url.protocol === 'file:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname));

/** A folder on the disk stands for a whole store. It never leads out of itself, and a store on the internet never leads to the disk. */
function insideStore(catalogue: URL | undefined, address: string) {
  if (!catalogue) throw new Error('There is no theme store.');
  const url = new URL(address, catalogue);
  const inside = path.dirname(catalogue.pathname);
  if (url.protocol !== catalogue.protocol || !isAllowed(url) || (url.protocol === 'file:' && !url.pathname.startsWith(`${inside}/`)))
    throw new Error('This address of the theme store is not allowed.');
  return url;
}

function emptyList(bytes: Buffer) {
  if (!bytes.length) return true;
  try {
    const list = JSON.parse(bytes.toString());
    return Array.isArray(list) ? !list.length : !list.signed && !list.signature && Array.isArray(list.themes) && !list.themes.length;
  } catch {
    return false;
  }
}

async function download(url: URL, maximum: number, timeout = 60_000): Promise<Buffer> {
  if (url.protocol === 'file:') {
    const file = fileURLToPath(url);
    if ((await fs.stat(file)).size > maximum) throw new Error('The file is larger than announced.');
    return fs.readFile(file);
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout), redirect: 'follow' });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (url.href === defaultAddress && response.status === 404) return Buffer.alloc(0);
    throw new Error(`The store answered ${response.status}.`);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > maximum) throw new Error('The file is larger than announced.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
