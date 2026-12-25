import { createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStore, DeskRefusal, LIST, stopTheme, takeIn } from '../src/modules/themes/theme-desk';
import { publicKeyText } from '../src/modules/themes/theme-publication';

const usage = `The store's side of publishing themes. STORE is its folder.
  bun scripts/theme-store.ts create STORE               a new store with its own key
  bun scripts/theme-store.ts check STORE                look at the inbox and at everything public, change nothing
  bun scripts/theme-store.ts accept STORE               put what is right in the inbox into the store
  bun scripts/theme-store.ts stop STORE THEME_ID REASON take a theme out for good
The key of the store is read from THEME_STORE_KEY, or else from store-key.pem in the folder.
`;
const [command, folder, id, ...reason] = process.argv.slice(2);
const directory = path.resolve(folder ?? '');
const keyFile = path.join(directory, 'store-key.pem');
const readKey = async () => createPrivateKey(process.env.THEME_STORE_KEY || (await fs.readFile(keyFile)));
const say = (text: string) => process.stdout.write(`${text}\n`);

async function create() {
  const { privateKey } = generateKeyPairSync('ed25519');
  await createStore(directory, privateKey);
  await fs.writeFile(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
  say(`ORBIS_THEME_CATALOGUE=${pathToFileURL(path.join(directory, LIST))}\nORBIS_THEME_CATALOGUE_KEY=${publicKeyText(privateKey)}`);
}

async function look(key: KeyObject | null) {
  const results = await takeIn(directory, key);
  for (const { about, refusal } of results) say(refusal === null ? `${about}: ${key ? 'now public' : 'fine'}` : `${about}: refused. ${refusal}`);
  if (!results.length) say('Nothing waits in the inbox.');
  if (results.some(({ refusal }) => refusal !== null)) process.exitCode = 1;
}

try {
  if (command === 'create' && folder) await create();
  else if (command === 'check' && folder) await look(null);
  else if (command === 'accept' && folder) await look(await readKey());
  else if (command === 'stop' && folder && id && reason.length) await stopTheme(directory, await readKey(), id, reason.join(' '));
  else {
    process.stderr.write(usage);
    process.exitCode = 1;
  }
} catch (error) {
  if (!(error instanceof DeskRefusal)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
