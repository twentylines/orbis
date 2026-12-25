import { absent, isMissing, readPrivateFile } from '@/common/read-private-file';
import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import type { LoggerService } from '@/core/logger/logger.service';
import fs from 'node:fs/promises';
import { maximumPackage } from './theme-files';
import {
  emptyRecord,
  type InstalledTheme,
  installedSchema,
  maximumRecord,
  maximumThemes,
  rememberOrigins,
  type ThemeRecord,
  themeRecordSchema,
  type Withdrawn,
} from './theme-schemas';

export type ListedTheme = InstalledTheme & { withdrawn?: Withdrawn };
export type Readable = { state: 'healthy' | 'repaired'; themes: ListedTheme[]; record: ThemeRecord };
/** While it is unknown what is installed or withdrawn, nothing is used, changed or deleted. */
export type Known = Readable | { state: 'unknown'; themes: []; reason: string };

const unreadable = 'Orbis cannot read which themes are installed or withdrawn, so it uses its own look and changes nothing.';
export const unknownReason = `${unreadable} Check the disk and restart the server. If that does not help, an operator can repair the themes.`;
const waitingReason =
  'A settings restore was cut short and still has to be taken back, so themes stay as they are. Open Settings > Backup & recovery and choose Roll back.';
const recordLost = 'Orbis lost its record of withdrawn themes. Allow this theme again if you trust it.';
const retryAfter = 30_000;
const LIST = 'installed.json';
const RECORD = 'withdrawals.json';

/** The disk or a permission failed, so what is there may be fine. Anything else is about the contents. */
const isDiskError = (error: unknown) => typeof (error as NodeJS.ErrnoException | null)?.errno === 'number';
const encode = (value: unknown) => `${JSON.stringify(value)}\n`;
const plain = ({ withdrawn: _withdrawn, ...theme }: ListedTheme): InstalledTheme => theme;

export function withdrawalOf(
  record: ThemeRecord,
  { id, version, source, origin }: Pick<InstalledTheme, 'id' | 'version' | 'source' | 'origin'>,
): Withdrawn | undefined {
  const own = record.own.find((entry) => entry.id === id && entry.reason !== null && (entry.version ?? version) === version);
  if (own?.reason) return { reason: own.reason, by: 'operator' };
  const decided = record.own.some((entry) => entry.id === id && entry.version === undefined);
  if (record.lost && !decided) return { reason: recordLost, by: 'operator' };
  if (source !== 'catalogue') return undefined;
  const entries = record.stores.flatMap((store) => (!origin || store.key === origin.store ? store.withdrawn : []));
  const found = entries.find((entry) => entry.id === id && (entry.versions?.includes(version) ?? true));
  return found && { reason: found.reason, by: 'catalogue' };
}

type Contents<T> = { value: T } | 'missing' | 'damaged';

/**
 * The only place that reads and writes what is installed and what is withdrawn. The record of withdrawals always exists
 * before the first theme, so without it nobody can tell what may be used.
 */
export class ThemeList {
  private failedUntil = 0;
  private toldAt = 0;

  constructor(
    private readonly place: (...names: string[]) => string,
    private readonly describe: (bytes: Buffer) => Promise<Pick<InstalledTheme, 'id' | 'name' | 'version' | 'api'>>,
    /** Whether a settings restore still needs everything here as it is. */
    private readonly waiting: () => Promise<boolean>,
    private readonly logger: LoggerService,
  ) {}

  private async read<T>(name: string, maximum: number, schema: { assert: (value: unknown) => T }): Promise<Contents<T>> {
    try {
      const found = await readPrivateFile(this.place(name), { maximum }).catch(absent);
      return found ? { value: schema.assert(JSON.parse(found.bytes.toString())) } : 'missing';
    } catch (error) {
      if (isDiskError(error)) throw error;
      return 'damaged';
    }
  }

  private async contents() {
    return {
      record: await this.read(RECORD, maximumRecord, themeRecordSchema),
      list: await this.read(LIST, 1024 * 1024, installedSchema),
    };
  }

  private async packages() {
    const names = await fs.readdir(this.place('packs')).catch((error) => {
      if (isMissing(error)) return [];
      throw error;
    });
    return names.flatMap((name) => /^([a-f0-9]{64})\.orbis$/.exec(name)?.[1] ?? []);
  }

  private unknown(error?: unknown): Known {
    if (this.toldAt < Date.now() - retryAfter) this.logger.error(unreadable, error);
    this.toldAt = Date.now();
    return { state: 'unknown', themes: [], reason: unknownReason };
  }

  private readable(state: Readable['state'], themes: InstalledTheme[], record: ThemeRecord): Readable {
    const listed = themes.map((theme) => {
      const withdrawn = withdrawalOf(record, theme);
      return withdrawn ? { ...theme, withdrawn } : theme;
    });
    return { state, themes: listed, record };
  }

  /** Changes nothing. "repairable" means that the packages and the record of withdrawals can replace the list. */
  async look(): Promise<Known | 'repairable'> {
    if (this.failedUntil > Date.now()) return { state: 'unknown', themes: [], reason: unknownReason };
    try {
      const { record, list } = await this.contents();
      if (typeof record === 'object' && typeof list === 'object') return this.readable('healthy', list.value.themes, record.value);
      const empty = list === 'missing' && !(await this.packages()).length;
      if (record === 'missing' && empty) return this.readable('healthy', [], emptyRecord);
      if (typeof record !== 'object') return this.unknown(`${RECORD} is ${record}`);
      return empty ? this.readable('healthy', [], record.value) : 'repairable';
    } catch (error) {
      return this.unknown(error);
    }
  }

  /** The same, and makes a lost list again. Only for whoever holds the queue of the store. */
  async settle(): Promise<Known> {
    const seen = await this.look();
    if (seen !== 'repairable') return seen;
    if (await this.waiting()) return { state: 'unknown', themes: [], reason: waitingReason };
    try {
      const { record } = await this.contents();
      if (typeof record !== 'object') throw new Error(`${RECORD} is ${record}`);
      const themes = await this.rebuild(record.value);
      await this.keepAside(LIST);
      await this.writeList(themes);
      return this.readable('repaired', themes, record.value);
    } catch (error) {
      this.failedUntil = Date.now() + retryAfter;
      return this.unknown(error);
    }
  }

  /** The same, for whoever is going to change something. */
  async settleForChange(): Promise<Known> {
    return (await this.waiting()) ? { state: 'unknown', themes: [], reason: waitingReason } : this.settle();
  }

  /** An operator asked for it. Without the old record every theme stays off until it is allowed again. */
  async repair(): Promise<Known> {
    this.failedUntil = 0;
    const seen = await this.settleForChange();
    if (seen.state !== 'unknown' || seen.reason === waitingReason) return seen;
    this.failedUntil = 0;
    try {
      const { record, list } = await this.contents();
      const known = typeof record === 'object' ? record.value : emptyRecord;
      const themes = typeof list === 'object' ? list.value.themes : await this.rebuild(known);
      const next: ThemeRecord = typeof record === 'object' ? known : rememberOrigins({ ...known, lost: true }, themes);
      await fs.mkdir(this.place(), { recursive: true, mode: 0o700 });
      await this.keepAside(RECORD);
      await this.writeRecord(next);
      await this.keepAside(LIST);
      await this.writeList(themes);
      return this.readable('repaired', themes, next);
    } catch (error) {
      return this.unknown(error);
    }
  }

  private async keepAside(name: string) {
    await fs.copyFile(this.place(name), this.place(`${name}.damaged`)).catch((error) => {
      if (!isMissing(error)) throw error;
    });
  }

  /** Every package describes itself. One that does not is put aside, never deleted. */
  private async rebuild({ fromStore }: ThemeRecord): Promise<InstalledTheme[]> {
    const found: InstalledTheme[] = [];
    const aside: string[] = [];
    for (const digest of await this.packages()) {
      const file = this.place('packs', `${digest}.orbis`);
      const { mtimeMs } = await fs.lstat(file);
      try {
        const { bytes } = await readPrivateFile(file, { maximum: maximumPackage });
        if (sha256Hex(bytes) !== digest) throw new Error('The package changed on the disk.');
        const about = await this.describe(bytes);
        const saved = fromStore.find((entry) => (typeof entry === 'string' ? entry : entry.digest) === digest);
        const source = saved ? 'catalogue' : 'file';
        found.push({
          ...about,
          ...(typeof saved === 'object' ? { origin: saved.origin } : {}),
          digest,
          bytes: bytes.length,
          addedAt: Math.max(1, Math.floor(mtimeMs)),
          source,
        });
      } catch (error) {
        if (isDiskError(error)) throw error;
        this.logger.error(`The theme package ${digest} cannot be used and is put aside`, error);
        aside.push(digest);
      }
    }
    const newest = new Map<string, InstalledTheme>();
    for (const theme of found.sort((left, right) => right.addedAt - left.addedAt)) {
      if (!newest.has(theme.id) && newest.size < maximumThemes) newest.set(theme.id, theme);
      else aside.push(theme.digest);
    }
    for (const digest of aside) await fs.rename(this.place('packs', `${digest}.orbis`), this.place('packs', `${digest}.orbis.aside`));
    return [...newest.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  async writeRecord(record: ThemeRecord) {
    const text = encode(themeRecordSchema.assert(record));
    if (Buffer.byteLength(text) > maximumRecord) throw new Error('The record of withdrawn themes is full.');
    await writePrivateFile(this.place(RECORD), text);
  }

  async writeList(themes: ListedTheme[]) {
    await writePrivateFile(this.place(LIST), encode(installedSchema.assert({ version: 1, themes: themes.map(plain) })));
  }

  /** Both files exist from here on, so a missing one is noticed. */
  async begin(record: ThemeRecord) {
    const { record: before, list } = await this.contents();
    if (before === 'missing') await this.writeRecord(record);
    if (list === 'missing') await this.writeList([]);
  }

  /** Forgets packages that no theme refers to. Only for a list that was healthy before the change. */
  async sweep() {
    const { list } = await this.contents();
    if (typeof list !== 'object') return null;
    const kept = new Set(list.value.themes.map(({ digest }) => digest));
    for (const name of await fs.readdir(this.place('packs'))) {
      const digest = /^([a-f0-9]{64})\.orbis(?:\.[a-f0-9-]{36}\.tmp)?$/.exec(name)?.[1];
      if (digest && !(name.endsWith('.orbis') && kept.has(digest))) await fs.rm(this.place('packs', name), { force: true });
    }
    return kept;
  }
}
