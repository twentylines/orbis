import { absent } from '@/common/read-private-file';
import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { publicFiles } from '@/modules/themes/public-files';
import { addVersion, DeskRefusal } from '@/modules/themes/theme-catalogue-writer';
import { checkTheme, themeOf } from '@/modules/themes/theme-check';
import { createStore, openStore, refusalFor, saveCatalogue } from '@/modules/themes/theme-desk';
import { collectFiles, writePackage } from '@/modules/themes/theme-files';
import { publicKeyText } from '@/modules/themes/theme-publication';
import { formatMessage } from '@runtipi/common/schemas/theme/messages';
import type { KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const readme = `# Orbis themes

Open Store, then Themes in Orbis to install a theme.

## Make your own

1. In Orbis, open Store, then Themes, and select "Create your own". You get a small theme that works.
2. Download it from the menu of its card and unpack it.
3. Change its files. \`theme.json\` holds the name and the colours, \`theme.css\` the look, and \`templates\` what stands where, for example the start menu.
4. Select "Add a folder" to see it. Orbis names the file and the line of every mistake.

An AI that is connected to Orbis can read the whole guide by itself and make a theme for you.

## Submit it

1. In Orbis, choose Publish, check what will be public and save the ZIP.
2. Sign in to GitHub in the tab Orbis opens, drop the ZIP into the form and submit the issue.
3. Read the automatic check in the issue. If it asks for changes, edit the issue and replace the ZIP.
4. The store owner reviews the pictures and publishes the theme if approved.
`;

async function source(directory: string) {
  const sent = new Map<string, Buffer>();
  for (const entry of await fs.readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new DeskRefusal(`Remove the link or special file ${entry.name}.`);
    const file = path.join(entry.parentPath, entry.name);
    sent.set(path.relative(directory, file).split(path.sep).join('/'), await fs.readFile(file));
  }
  const folder = collectFiles(sent);
  const checked = checkTheme(folder);
  const manifest = themeOf(checked);
  if (!checked.ok || !manifest) throw new DeskRefusal(checked.messages.map(formatMessage).join('\n') || 'Choose a theme folder.');
  if (!manifest.author || !manifest.licence) throw new DeskRefusal('A public theme needs a licence and an author.');
  const { files, found } = publicFiles(folder, checked, [
    { what: 'a computer name', text: os.hostname() },
    { what: 'an account name', text: os.userInfo().username },
    { what: 'a home folder', text: os.homedir() },
  ]);
  if (found.length) throw new DeskRefusal(found.map(({ file, line, what }) => `${file}:${line} contains ${what}.`).join('\n'));
  return { files, id: manifest.id, version: manifest.version };
}

async function put(directory: string, name: string, bytes: Buffer | string) {
  const file = path.join(directory, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  if ((await fs.readFile(file).catch(absent))?.equals(Buffer.from(bytes))) return;
  await writePrivateFile(file, bytes);
}

export async function buildStore(directory: string, key: KeyObject, date: string, folders: string[]) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)
    throw new DeskRefusal('Use a release date like 2026-12-25.');
  if (!(await fs.stat(path.join(directory, 'store.json')).catch(absent))) await createStore(directory, key);
  const store = await openStore(directory);
  if (publicKeyText(key) !== store.keyText) throw new DeskRefusal('This is the key of another store.');
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'build-themes-'));
  try {
    for (const folder of folders.sort()) {
      const { files, id, version } = await source(folder);
      const known = store.catalogue.themes.find((entry) => entry.id === id);
      const release = known?.versions.find((item) => item.version === version);
      if (release && release.package.sha256 === sha256Hex(writePackage(files).bytes)) continue;
      const reason = refusalFor(store.catalogue, id, version, store.keyText);
      if (reason) throw new DeskRefusal(reason);
      await addVersion(store.catalogue, staging, files, { date, key: store.keyText });
    }
    const outputs = await fs.readdir(staging, { recursive: true, withFileTypes: true });
    for (const entry of outputs) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      await put(directory, path.relative(staging, file), await fs.readFile(file));
    }
    await put(directory, 'README.md', readme);
    await put(
      directory,
      'LICENSE',
      'SPDX-License-Identifier: AGPL-3.0-only\nhttps://www.gnu.org/licenses/agpl-3.0.txt\nIndividual themes and fonts carry their own licences.\n',
    );
    await put(directory, 'inbox/.gitkeep', '');
    await put(directory, '.github/ISSUE_TEMPLATE/config.yml', 'blank_issues_enabled: false\n');
    await put(
      directory,
      '.github/ISSUE_TEMPLATE/theme.yml',
      `name: Submit a theme
description: Drop the ZIP saved by Orbis here.
body:
  - type: textarea
    id: theme
    attributes:
      label: Theme ZIP
      description: Drop the ZIP saved by Orbis here.
    validations:
      required: true
`,
    );
    await put(directory, '.github/workflows/store.yml', await fs.readFile(path.join(import.meta.dirname, 'theme-inbox.yml')));
    if (outputs.length) await saveCatalogue(store, key);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
