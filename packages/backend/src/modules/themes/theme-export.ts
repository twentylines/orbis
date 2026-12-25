import { SHA256, sha256Hex } from '@/common/values';
import { compareVersions } from '@runtipi/common/schemas/theme/version';
import { type } from 'arktype';
import { type Choice, choiceSchema, type InstalledTheme, installedThemeSchema, maximumStored, maximumThemes, noChoice } from './theme-schemas';
import type { ThemeStoreService } from './theme-store.service';

/** Earlier releases read assets of at most this size, and skip what they do not know. */
const pieceBytes = 4 * 1024 * 1024;
const stateSchema = type({
  formatVersion: '2',
  /** All packages one after another, in the order of `themes`, cut into pieces. */
  pieces: type(SHA256).array().atMostLength(24),
  themes: installedThemeSchema.array().atMostLength(maximumThemes),
  account: choiceSchema,
  signIn: choiceSchema,
}).onUndeclaredKey('reject');
type ThemesState = typeof stateSchema.infer;
type Asset = { id: string; data: Buffer };

export const isThemesState = (value: unknown): value is ThemesState => stateSchema.allows(value);
const isNothing = ({ theme, mode, scheme }: Choice) => theme === null && mode === null && scheme === null;

/** The installed themes, and what this account and the sign-in screen use. Nothing about other accounts. */
export async function exportThemes(store: ThemeStoreService, ownerId: number): Promise<{ state: ThemesState; assets: Asset[] } | null> {
  const themes: InstalledTheme[] = [];
  const packages: Buffer[] = [];
  for (const theme of (await store.installed()).themes) {
    // Without its package a theme is only a name.
    const bytes = await store.readPackageFile(theme.digest).catch(() => null);
    if (!bytes) continue;
    themes.push(theme);
    packages.push(bytes);
  }
  const usable = (choice: Choice) => (choice.theme === null || themes.some(({ id }) => id === choice.theme) ? choice : noChoice);
  const [account, signIn] = [usable(await store.choice(ownerId)), usable(await store.choice('sign-in'))];
  if (!themes.length && isNothing(account) && isNothing(signIn)) return null;
  const all = Buffer.concat(packages);
  const pieces: string[] = [];
  const assets = new Map<string, Buffer>();
  for (let at = 0; at < all.length; at += pieceBytes) {
    const data = all.subarray(at, at + pieceBytes);
    const id = sha256Hex(data);
    pieces.push(id);
    assets.set(id, data);
  }
  return { state: { formatVersion: 2, pieces, themes, account, signIn }, assets: [...assets].map(([id, data]) => ({ id, data })) };
}

type Target = { relative: string; data: Buffer | null };
const encode = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);

/** The files that a restore has to write. A backup without themes comes from somebody who used the Orbis look. */
export async function importThemes(store: ThemeStoreService, ownerId: number, saved?: { state: ThemesState; assets: Asset[] }): Promise<Target[]> {
  const account = `themes/accounts/${ownerId}.json`;
  if (!saved) return [{ relative: account, data: null }];
  const { state } = saved;
  const pieces = new Map(saved.assets.map(({ id, data }) => [id, data]));
  const all = Buffer.concat(state.pieces.map((id) => pieces.get(id) ?? Buffer.alloc(0)));
  const packages = new Map<string, Buffer>();
  let at = 0;
  for (const { id, digest, bytes } of state.themes) {
    const data = all.subarray(at, at + bytes);
    at += bytes;
    if (sha256Hex(data) !== digest) throw new Error('A theme in this backup is damaged.');
    // What this Orbis would not install is left out, and does not keep the other settings back.
    const found = await store.describe(data).catch(() => null);
    if (found?.ok && found.id === id) packages.set(digest, data);
  }
  if (at !== all.length) throw new Error('The themes in this backup are not complete.');

  const installed = await store.installed();
  const themes = new Map(installed.themes.map((theme) => [theme.id, theme]));
  const files: Target[] = [];
  const used = [state.account.theme, state.signIn.theme];
  // Whatever does not fit beside the themes of this server is left out, and what somebody uses comes first.
  for (const theme of [...state.themes].sort((a, b) => Number(used.includes(b.id)) - Number(used.includes(a.id)))) {
    const data = packages.get(theme.digest);
    if (!data) continue;
    const here = themes.get(theme.id);
    if (here && compareVersions(here.version, theme.version) > 0) continue;
    const total = [...themes.values()].reduce((sum, { bytes }) => sum + bytes, theme.bytes - (here?.bytes ?? 0));
    if (total > maximumStored || (!here && themes.size >= maximumThemes)) continue;
    const withdrawn = here?.withdrawn ?? theme.withdrawn;
    themes.set(theme.id, { ...(here?.digest === theme.digest ? here : theme), ...(withdrawn ? { withdrawn } : {}) });
    files.push({ relative: `themes/packs/${theme.digest}.orbis`, data });
  }
  const choice = (value: ThemesState['account']) => {
    const next = value.theme !== null && !themes.has(value.theme) ? noChoice : { ...noChoice, ...value };
    return isNothing(next) ? null : encode(next);
  };
  const list = { ...installed, themes: [...themes.values()].sort((a, b) => (a.id < b.id ? -1 : 1)) };
  return [
    ...files,
    { relative: 'themes/installed.json', data: encode(list) },
    { relative: 'themes/installed.saved.json', data: encode(list) },
    { relative: account, data: choice(state.account) },
    { relative: 'themes/sign-in.json', data: choice(state.signIn) },
  ];
}
