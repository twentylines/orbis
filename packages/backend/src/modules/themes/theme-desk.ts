import { absent } from '@/common/read-private-file';
import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { compareVersions } from '@runtipi/common/schemas/theme/version';
import { type } from 'arktype';
import type { KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Catalogue, openCatalogue, reasonFor } from './theme-catalogue-schema';
import { addVersion, checkChange, DeskRefusal, sealCatalogue } from './theme-catalogue-writer';
import { checkTheme, themeOf } from './theme-check';
import { maximumPackage, PackageProblem, readPackage, writePackage } from './theme-files';
import { type Publish, publicKeySchema, publicKeyText, readLetter, readPublicKey, type Withdraw } from './theme-publication';

export { DeskRefusal };

export const LIST = 'catalogue.json';
/** What was sent and waits for the store: a signed letter, and next to it the package it speaks about. */
export const INBOX = 'inbox';
const STORE = 'store.json';
export const maximumLetter = 64 * 1024;
const storeSchema = type({ version: '1', key: publicKeySchema }).onUndeclaredKey('reject');

type Store = { directory: string; keyText: string; catalogue: Catalogue };
export type Taken = { name: string; about: string; refusal: string | null };

export async function createStore(directory: string, key: KeyObject) {
  await fs.mkdir(path.join(directory, INBOX), { recursive: true });
  const store = `${JSON.stringify({ version: 1, key: publicKeyText(key) })}\n`;
  await writePrivateFile(path.join(directory, STORE), store, { exclusive: true });
  await writePrivateFile(path.join(directory, LIST), sealCatalogue({ version: 1, issue: 0, themes: [], withdrawn: [] }, key), { exclusive: true });
}

/** Puts something into the inbox of a store in a folder. The letter comes last, so nobody finds one without its package. */
export async function post(directory: string, letter: string, bytes?: Buffer) {
  const read = readLetter(letter);
  if (!read) throw new Error('Only a signed letter can be sent.');
  const { statement, key } = read;
  const [what, unique] = statement.action === 'publish' ? [statement.version, key] : ['withdrawal', letter];
  const file = path.join(directory, INBOX, `${statement.id}-${what}-${sha256Hex(unique).slice(0, 8)}`);
  if (bytes) await writePrivateFile(`${file}.orbis`, bytes);
  await writePrivateFile(`${file}.json`, letter);
}

/** What somebody sent that the store has not looked at yet. */
export async function waitingFrom(directory: string, key: string) {
  const letters = await lettersIn(directory);
  return letters.flatMap(({ read }) => {
    if (read?.key !== key) return [];
    const { action, id } = read.statement;
    return { action, id, versions: read.statement.action === 'publish' ? [read.statement.version] : read.statement.versions };
  });
}

async function lettersIn(directory: string) {
  const inbox = path.join(directory, INBOX);
  const entries = await fs.readdir(inbox, { withFileTypes: true });
  const names = entries.flatMap((entry) => (entry.isFile() && entry.name.endsWith('.json') ? entry.name.slice(0, -'.json'.length) : []));
  const letters = await Promise.all(
    names.sort().map(async (name) => {
      const letter = await readUpTo(path.join(inbox, `${name}.json`), maximumLetter);
      return { name, read: letter && readLetter(letter.toString()) };
    }),
  );
  const version = ({ read }: (typeof letters)[number]) => (read?.statement.action === 'publish' ? read.statement.version : null);
  return letters.sort((left, right) => {
    const [a, b] = [version(left), version(right)];
    return a && b ? compareVersions(a, b) : Number(b !== null) - Number(a !== null);
  });
}

/** Only whoever checks hears about them: a package that is just being sent has no letter yet. */
async function strangersIn(directory: string) {
  const names = await fs.readdir(path.join(directory, INBOX));
  return names.filter(
    (name) => !/\.(?:json|orbis)$|^\.gitkeep$/.test(name) || (name.endsWith('.orbis') && !names.includes(name.replace(/orbis$/, 'json'))),
  );
}

async function readUpTo(file: string, maximum: number) {
  const info = await fs.lstat(file).catch(absent);
  return info?.isFile() && info.size <= maximum ? fs.readFile(file) : null;
}

export async function openStore(directory: string): Promise<Store> {
  const { key: keyText } = storeSchema.assert(JSON.parse(await fs.readFile(path.join(directory, STORE), 'utf8')));
  const key = readPublicKey(keyText);
  const catalogue = key && openCatalogue(await fs.readFile(path.join(directory, LIST)), key);
  if (!catalogue) throw new DeskRefusal(`${LIST} was not signed with the key in ${STORE}. Bring back the last version of both files.`);
  const pictures = catalogue.themes.flatMap(({ icon, pictures = [] }) => (icon ? [icon, ...pictures] : pictures));
  const changed: string[] = [];
  for (const { url, sha256 } of [...catalogue.themes.flatMap(({ versions }) => versions.map((release) => release.package)), ...pictures]) {
    const bytes = await fs.readFile(path.join(directory, url)).catch(absent);
    if (!bytes) changed.push(`${url} is missing.`);
    else if (sha256Hex(bytes) !== sha256) changed.push(`${url} was changed.`);
  }
  if (changed.length)
    throw new DeskRefusal([...changed, 'What is public never changes. Bring back these files, and send a new version instead.'].join('\n'));
  return { directory, keyText, catalogue };
}

/** Looks at everything in the inbox. With the key of the store it takes in what is right, without one it changes nothing. It believes nothing it was sent. */
export async function takeIn(directory: string, key: KeyObject | null): Promise<Taken[]> {
  const store = await openStore(directory);
  if (key && publicKeyText(key) !== store.keyText) throw new DeskRefusal('This is the key of another store.');
  const letters = await lettersIn(directory);
  const target = key ? directory : await fs.mkdtemp(path.join(os.tmpdir(), 'theme-store-'));
  const results: Taken[] = key
    ? []
    : (await strangersIn(directory)).map((name) => ({
        name,
        about: name,
        refusal: 'It does not belong to a signed letter. Publish themes from Orbis.',
      }));
  try {
    for (const { name, read } of letters) {
      const { statement } = read ?? {};
      const about = statement
        ? `${statement.id} ${statement.action === 'publish' ? statement.version : `without ${statement.versions.join(', ')}`}`
        : name;
      const refusal = await receive({ ...store, directory: target }, read, path.join(directory, INBOX, `${name}.orbis`)).then(
        () => null,
        (error) => {
          if (error instanceof DeskRefusal) return error.message;
          throw error;
        },
      );
      results.push({ name, about, refusal });
    }
    if (key && results.some(({ refusal }) => refusal === null)) await saveCatalogue(store, key);
  } finally {
    if (!key) await fs.rm(target, { recursive: true, force: true });
  }
  if (key)
    for (const { name } of results) for (const end of ['json', 'orbis']) await fs.rm(path.join(directory, INBOX, `${name}.${end}`), { force: true });
  return results;
}

/** The store itself stops a theme for good, whoever published it. */
export async function stopTheme(directory: string, key: KeyObject, id: string, reason: string) {
  const store = await openStore(directory);
  if (!store.catalogue.themes.some((theme) => theme.id === id)) throw new DeskRefusal(`The store has no theme with the id "${id}".`);
  store.catalogue.withdrawn = [...store.catalogue.withdrawn.filter((entry) => entry.id !== id || entry.versions), { id, reason }];
  await saveCatalogue(store, key);
}

export async function saveCatalogue({ directory, keyText, catalogue }: Store, key: KeyObject) {
  if (publicKeyText(key) !== keyText) throw new DeskRefusal('This is the key of another store.');
  catalogue.issue++;
  await writePrivateFile(path.join(directory, LIST), sealCatalogue(catalogue, key));
}

async function receive(store: Store, read: ReturnType<typeof readLetter>, file: string) {
  if (!read) throw new DeskRefusal('The signature is not right.');
  const { statement } = read;
  const bytes = statement.action === 'publish' ? await readUpTo(file, maximumPackage) : null;
  return receiveSubmission(store, read, bytes);
}

export async function receiveSubmission(store: Store, { statement, key }: NonNullable<ReturnType<typeof readLetter>>, bytes: Buffer | null) {
  if (statement.store !== store.keyText) throw new DeskRefusal('This was written for another store.');
  if (statement.action === 'withdraw') return withdraw(store, statement, key);

  if (!bytes) throw new DeskRefusal('The theme itself is missing.');
  return publish(store, statement, key, bytes);
}

async function publish({ catalogue, directory }: Store, { id, version, sha256, bytes: size, notes }: Publish, key: string, bytes: Buffer) {
  if (bytes.length !== size || sha256Hex(bytes) !== sha256) throw new DeskRefusal('The theme arrived damaged. Send it again.');
  const files = await readPackage(bytes, true).catch((error) => {
    throw error instanceof PackageProblem ? new DeskRefusal(error.message) : error;
  });
  const checked = checkTheme(files);
  const manifest = themeOf(checked);
  const [first] = checked.messages.filter(({ level }) => level === 'error');
  if (!checked.ok || !manifest) throw new DeskRefusal(first ? `${first.message} ${first.fix}` : 'This is not a theme.');
  if (manifest.id !== id || manifest.version !== version) throw new DeskRefusal('The theme is another one than the signed one.');
  if (!manifest.licence || !manifest.author) throw new DeskRefusal('A public theme needs a licence and an author.');
  // What is public has to be the very file its publisher signed.
  if (!writePackage(files).bytes.equals(bytes)) throw new DeskRefusal('Orbis did not pack this theme. Publish it from Orbis.');
  const refusal = refusalFor(catalogue, id, version, key);
  if (refusal) throw new DeskRefusal(refusal);
  const date = new Date().toISOString().slice(0, 10);
  await addVersion(catalogue, directory, files, { date, key, ...(notes ? { notes } : {}) }, checked);
}

async function withdraw({ catalogue }: Store, { id, versions, reason }: Withdraw, key: string) {
  const entry = catalogue.themes.find((theme) => theme.id === id);
  if (entry?.publisher?.key !== key) throw new DeskRefusal('Only its publisher can withdraw a theme.');
  const known = versions.filter((version) => entry.versions.some((release) => release.version === version) && !reasonFor(catalogue, id, version));
  if (!known.length || known.length !== versions.length || new Set(known).size !== known.length)
    throw new DeskRefusal('These versions are not public.');
  const withdrawn = [...catalogue.withdrawn, { id, versions: known, reason }];
  checkChange({ ...catalogue, withdrawn });
  catalogue.withdrawn = withdrawn;
}

/** Why this key cannot publish this version. The server asks the same before it sends anything. */
export function refusalFor(catalogue: Catalogue, id: string, version: string, key: string | null): string | null {
  const entry = catalogue.themes.find((theme) => theme.id === id);
  const stopped = catalogue.withdrawn.find((withdrawal) => withdrawal.id === id && !withdrawal.versions);
  if (stopped) return `The store withdrew this theme: ${stopped.reason}`;
  if (!entry) return null;
  if (!key || entry.publisher?.key !== key) return `Somebody else already published a theme with the id "${id}". Choose another id.`;
  const newest =
    entry.versions
      .map((release) => release.version)
      .sort(compareVersions)
      .at(-1) ?? '';
  return compareVersions(version, newest) > 0 ? null : `Version ${newest} is already public. Give this one a higher version.`;
}
