import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { addVersion, sealCatalogue } from '../src/modules/themes/theme-catalogue-writer';
import { KEY, LIST, readCatalogueFile } from '../src/modules/themes/theme-desk';
import { publicKeyText } from '../src/modules/themes/theme-publication';

const [target, ...rest] = process.argv.slice(2);
if (!target) {
  process.stderr.write('Makes a theme store in a folder of this computer, to test installing, updating, publishing and withdrawing.\n');
  process.stderr.write('  bun scripts/theme-catalogue.ts STORE [THEME_FOLDER...] [--orbis 0.9.15]\n');
  process.stderr.write('  bun scripts/theme-catalogue.ts STORE --withdraw THEME_ID REASON\n');
  process.exit(1);
}
const store = path.resolve(target);
await fs.mkdir(store, { recursive: true });
const [keyFile, listFile] = [KEY, LIST].map((name) => path.join(store, name)) as [string, string];
if (!existsSync(keyFile))
  await fs.writeFile(keyFile, generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
const key = createPrivateKey(await fs.readFile(keyFile));
const catalogue = await readCatalogueFile(listFile);

async function readFolder(folder: string) {
  const files = new Map<string, Uint8Array>();
  for (const entry of await fs.readdir(folder, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(folder, file);
    if (entry.isFile() && !name.split(path.sep).some((step) => step.startsWith('.'))) files.set(name, await fs.readFile(file));
  }
  return files;
}

if (rest[0] === '--withdraw') {
  const [, id = '', reason = ''] = rest;
  catalogue.withdrawn = [...catalogue.withdrawn.filter((entry) => entry.id !== id), { id, reason }];
} else {
  const at = rest.indexOf('--orbis');
  const [, orbis = '0.9.15'] = at < 0 ? [] : rest.splice(at, 2);
  for (const folder of rest)
    await addVersion(catalogue, store, await readFolder(path.resolve(folder)), { orbis, date: new Date().toISOString().slice(0, 10) });
}
catalogue.issue++;
await fs.writeFile(listFile, sealCatalogue(catalogue, key));
process.stdout.write(`ORBIS_THEME_CATALOGUE=${pathToFileURL(listFile)}\nORBIS_THEME_CATALOGUE_KEY=${publicKeyText(key)}\n`);
