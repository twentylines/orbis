import { enterBackupMutation } from '@/common/backup-maintenance';
import { sameJson, SHA256, sha256Hex } from '@/common/values';
import { LoggerService } from '@/core/logger/logger.service';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { orbisVersionOrder, parseOrbisVersion } from '@runtipi/common/schemas/orbis-release-channel';
import { contractVersion } from '@runtipi/common/schemas/theme/registry';
import { compareVersions, parseVersion } from '@runtipi/common/schemas/theme/version';
import { type } from 'arktype';
import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { maximumPackage, PackageProblem, readPackage } from './theme-files';
import { themeIdSchema } from './theme-schemas';
import { RefusedTheme, ThemeStoreService } from './theme-store.service';

const maximumCatalogue = 4 * 1024 * 1024;
const freshFor = 5 * 60_000;
const lookEvery = 12 * 60 * 60_000;
/** Signed in front of the text, so a signature for anything else is worthless here. */
export const signedAs = 'orbis-theme-catalogue-v1\n';

const versionSchema = type('string').narrow((value) => parseVersion(value) !== null);
const entrySchema = type({
  id: themeIdSchema,
  kind: 'string',
  name: '0 < string <= 60',
  'author?': 'string <= 80',
  'licence?': 'string <= 60',
  'description?': 'string <= 500',
  versions: type({
    version: versionSchema,
    /** Version of the public names it was made with. */
    api: 'number.integer >= 1',
    /** The oldest Orbis it works with. */
    orbis: type('string').narrow((value) => parseOrbisVersion(value) !== null),
    date: /^\d{4}-\d{2}-\d{2}$/,
    'notes?': 'string <= 2000',
    package: { url: '0 < string <= 500', bytes: `0 < number.integer <= ${maximumPackage}`, sha256: SHA256 },
  })
    .array()
    .atLeastLength(1)
    .atMostLength(200),
});
export const catalogueSchema = type({
  version: '1',
  /** Counts up with every publication. An older one is never accepted again. */
  issue: 'number.integer >= 0',
  themes: entrySchema.array().atMostLength(5000),
  /** Without versions the whole theme is withdrawn. */
  withdrawn: type({ id: themeIdSchema, 'versions?': versionSchema.array(), reason: '0 < string <= 500' }).array().atMostLength(5000),
});
export type Catalogue = typeof catalogueSchema.infer;
const envelopeSchema = type({ signed: 'string', signature: 'string <= 200' });

class StoreProblem extends Error {}
class Busy extends StoreProblem {}
const unreachable = 'The theme store cannot be reached. Try again later.';

type Entry = Catalogue['themes'][number];

@Injectable()
export class ThemeCatalogueService implements OnApplicationBootstrap, OnModuleDestroy {
  private known?: Catalogue;
  private readonly source: Source | null = null;
  private problem: string | null = null;
  private readAt = 0;
  private reading?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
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
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), lookEvery);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async refresh() {
    if (!this.source || Date.now() - this.readAt < freshFor) return;
    this.reading ??= this.read(this.source)
      .then(
        () => {
          this.problem = null;
          this.readAt = Date.now();
        },
        (error) => {
          if (!(error instanceof Busy)) this.readAt = Date.now();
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
    const envelope = envelopeSchema.assert(JSON.parse((await download(url, maximumCatalogue)).toString()));
    if (!verify(null, Buffer.from(signedAs + envelope.signed), key, Buffer.from(envelope.signature, 'base64')))
      throw new StoreProblem('The theme store could not prove that it is genuine, so nothing of it is used.');
    const catalogue = catalogueSchema.assert(JSON.parse(envelope.signed));
    await this.changing('theme catalogue', () => this.adopt(catalogue, keyText));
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

  private async adopt(catalogue: Catalogue, keyText: string) {
    await this.store.change(async (state, commit) => {
      if (state.catalogue?.key === keyText && catalogue.issue < state.catalogue.issue)
        throw new StoreProblem('The theme store answered with an older list than before, so it is not used.');
      const themes = state.themes.map((theme) => {
        if (theme.source !== 'catalogue' || theme.withdrawn?.by === 'operator') return theme;
        const { withdrawn: _before, ...rest } = theme;
        const reason = reasonFor(catalogue, theme.id, theme.version);
        return reason === undefined ? rest : { ...rest, withdrawn: { reason, by: 'catalogue' as const } };
      });
      const next = { ...state, themes, catalogue: { key: keyText, issue: catalogue.issue } };
      if (!sameJson(next, state)) await commit(next);
    });
  }

  /** The newest version for this Orbis, or why there is none. */
  private offer(entry: Entry): { newest: Entry['versions'][number] } | { problem: string } {
    const fitting = entry.versions
      .filter(({ api, orbis }) => api <= contractVersion && orbisVersionOrder(orbis, process.env.ORBIS_VERSION ?? '') !== 1)
      .sort((left, right) => compareVersions(right.version, left.version));
    const reasons = fitting.map(({ version }) => this.known && reasonFor(this.known, entry.id, version));
    const newest = fitting[reasons.indexOf(undefined)];
    if (newest) return { newest };
    return { problem: reasons[0] === undefined ? 'It needs a newer Orbis. Update Orbis first.' : `It was withdrawn: ${reasons[0]}` };
  }

  async list() {
    if (!this.source) return { available: false, problem: this.problem, themes: [] };
    await this.refresh();
    const installed = new Map((await this.store.installed()).themes.map((theme) => [theme.id, theme.version]));
    return {
      available: true,
      problem: this.problem,
      themes: (this.known?.themes ?? []).flatMap((entry) => {
        if (entry.kind !== 'theme') return [];
        const { versions: _versions, kind: _kind, ...about } = entry;
        const offer = this.offer(entry);
        const newest = 'newest' in offer ? offer.newest : null;
        return [
          {
            ...about,
            installed: installed.get(entry.id) ?? null,
            newest: newest && { version: newest.version, date: newest.date, notes: newest.notes ?? '', bytes: newest.package.bytes },
            problem: 'problem' in offer ? offer.problem : null,
          },
        ];
      }),
    };
  }

  /** Never asks the store itself, so a list of themes is there at once. */
  updateFor(id: string, version: string) {
    const entry = this.known?.themes.find((theme) => theme.id === id && theme.kind === 'theme');
    const offer = entry && this.offer(entry);
    if (!offer || !('newest' in offer) || compareVersions(offer.newest.version, version) <= 0) return null;
    return { version: offer.newest.version, notes: offer.newest.notes ?? '' };
  }

  async install(id: string) {
    if (!this.source) throw this.problem ? new ServiceUnavailableException(this.problem) : new NotFoundException('There is no theme store.');
    await this.refresh();
    if (!this.known) throw new ServiceUnavailableException(this.problem ?? unreachable);
    const entry = this.known.themes.find((theme) => theme.id === id && theme.kind === 'theme');
    if (!entry) throw new NotFoundException('The theme store does not have this theme.');
    const offer = this.offer(entry);
    if ('problem' in offer) throw new ConflictException(`${entry.name} cannot be installed. ${offer.problem}`);
    const { newest } = offer;
    let bytes: Buffer;
    try {
      bytes = await download(packageUrl(this.source.url, newest.package.url), newest.package.bytes);
    } catch (error) {
      this.logger.warn(`The theme ${id} could not be downloaded`, error);
      throw new ServiceUnavailableException(`${entry.name} could not be downloaded. Nothing was changed. Try again later.`);
    }
    if (bytes.length !== newest.package.bytes || sha256Hex(bytes) !== newest.package.sha256)
      throw new ConflictException(`The download of ${entry.name} is not what the store announced. Nothing was changed. Try again later.`);
    const files = await readPackage(bytes).catch((error) => {
      throw error instanceof PackageProblem ? new RefusedTheme(error.findings) : error;
    });
    return this.changing('theme from the store', () => this.store.install(files, 'catalogue', { id, version: newest.version })).catch((error) => {
      throw error instanceof Busy ? new ServiceUnavailableException(error.message) : error;
    });
  }
}

const reasonFor = ({ withdrawn }: Catalogue, id: string, version: string) =>
  withdrawn.find((entry) => entry.id === id && (entry.versions?.includes(version) ?? true))?.reason;

type Source = { url: URL; key: KeyObject; keyText: string };

function readSource(address: string | undefined, keyText: string | undefined): Source | null {
  if (!address && !keyText) return null;
  if (!address || !keyText) throw new StoreProblem('ORBIS_THEME_CATALOGUE and ORBIS_THEME_CATALOGUE_KEY are only used together.');
  const url = URL.parse(address);
  if (!url || !isAllowed(url)) throw new StoreProblem('ORBIS_THEME_CATALOGUE has to be an address that starts with https:// or file://.');
  // The fixed beginning of every Ed25519 public key in SPKI form.
  const raw = Buffer.from(keyText, 'base64');
  if (raw.length !== 32) throw new StoreProblem('ORBIS_THEME_CATALOGUE_KEY is not a public key.');
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  return { url, key: createPublicKey({ key: der, format: 'der', type: 'spki' }), keyText };
}

const isAllowed = (url: URL) =>
  url.protocol === 'https:' || url.protocol === 'file:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname));

/** A folder on the disk stands for a whole store. It never leads out of itself, and a store on the internet never leads to the disk. */
function packageUrl(catalogue: URL, address: string) {
  const url = new URL(address, catalogue);
  const inside = path.dirname(catalogue.pathname);
  if (url.protocol !== catalogue.protocol || !isAllowed(url) || (url.protocol === 'file:' && !url.pathname.startsWith(`${inside}/`)))
    throw new Error('The address of this package is not allowed.');
  return url;
}

async function download(url: URL, maximum: number): Promise<Buffer> {
  if (url.protocol === 'file:') {
    const file = fileURLToPath(url);
    if ((await fs.stat(file)).size > maximum) throw new Error('The file is larger than announced.');
    return fs.readFile(file);
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'follow' });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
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
