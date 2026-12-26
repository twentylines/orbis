import { eventStep, localIssue } from './theme-issue';
import { buildStore } from './build-theme-store';
import { createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStore, DeskRefusal, LIST, stopTheme, takeIn } from '../src/modules/themes/theme-desk';
import { publicKeyText } from '../src/modules/themes/theme-publication';

const usage = `The store's side of publishing themes. STORE is its folder.
  bun scripts/theme-store.ts create STORE               a new store with its own key
  bun scripts/theme-store.ts build STORE YYYY-MM-DD THEME...  add new releases from source folders
  bun scripts/theme-store.ts check STORE                look at the inbox and at everything public, change nothing
  bun scripts/theme-store.ts accept STORE               put what is right in the inbox into the store
  bun scripts/theme-store.ts review-issue STORE NUMBER  check the issue and save pictures locally
  bun scripts/theme-store.ts accept-issue STORE NUMBER SHA256  sign the reviewed ZIP and commit locally
  bun scripts/theme-store.ts stop STORE THEME_ID REASON take a theme out for good
The signing key is read from THEME_STORE_KEY or STORE-key.pem beside the store folder. Keep it private.
`;
const [command, folder, id, ...reason] = process.argv.slice(2);
const directory = path.resolve(folder ?? '');
const keyFile = async () => {
  const folder = await fs.realpath(directory);
  if (folder === path.dirname(folder)) throw new DeskRefusal('Choose a store folder with room for a private key beside it.');
  return `${folder}-key.pem`;
};
const readKey = async () => {
  if (process.env.THEME_STORE_KEY) return createPrivateKey(process.env.THEME_STORE_KEY);
  const file = await keyFile();
  const bytes = await fs.readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      throw new DeskRefusal(
        'No signing key was found. Move the old store-key.pem out of the folder to STORE-key.pem beside it, or set THEME_STORE_KEY.',
      );
    throw error;
  });
  return createPrivateKey(bytes);
};
const say = (text: string) => process.stdout.write(`${text}\n`);

async function create() {
  const { privateKey } = generateKeyPairSync('ed25519');
  await fs.mkdir(directory, { recursive: true });
  if ((await fs.readdir(directory)).includes('store.json')) throw new DeskRefusal('This folder already has a store.');
  await fs.writeFile(await keyFile(), privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
  await createStore(directory, privateKey);
  say(`ORBIS_THEME_CATALOGUE=${pathToFileURL(path.join(directory, LIST))}\nORBIS_THEME_CATALOGUE_KEY=${publicKeyText(privateKey)}`);
}

async function look(key: KeyObject | null) {
  const results = await takeIn(directory, key);
  for (const { about, refusal } of results) say(refusal === null ? `${about}: ${key ? 'now public' : 'fine'}` : `${about}: refused. ${refusal}`);
  if (!results.length) say('Nothing waits in the inbox.');
  if (results.some(({ refusal }) => refusal !== null)) process.exitCode = 1;
}

try {
  if ((command === 'check-issue' || command === 'report-issue') && folder && id && reason[0]) await eventStep(command, directory, id, reason[0]);
  else if (command === 'review-issue' && folder && id) say(await localIssue(directory, id, undefined, readKey));
  else if (command === 'accept-issue' && folder && id && reason[0]) say(await localIssue(directory, id, reason[0], readKey));
  else if (command === 'create' && folder) await create();
  else if (command === 'build' && folder && id && reason.length) await buildStore(directory, await readKey(), id, reason);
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
