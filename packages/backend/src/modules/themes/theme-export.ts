import { SHA256, sha256Hex } from '@/common/values';
import { compareVersions } from '@runtipi/common/schemas/theme/version';
import { type } from 'arktype';
import type { ListedTheme } from './theme-list';
import {
  type Choice,
  choiceSchema,
  savedThemeSchema,
  maximumStored,
  maximumThemes,
  noChoice,
  type ThemeRecord,
  rememberOrigins,
  sameOrigin,
} from './theme-schemas';
import type { ThemeStoreService } from './theme-store.service';

/** Earlier releases read assets of at most this size, and skip what they do not know. */
const pieceBytes = 4 * 1024 * 1024;
const stateSchema = type({
  formatVersion: '2',
  /** All packages one after another, in the order of `themes`, cut into pieces. */
  pieces: type(SHA256).array().atMostLength(24),
  themes: savedThemeSchema
    .array()
    .atMostLength(maximumThemes)
    .narrow((themes) => new Set(themes.map(({ id }) => id)).size === themes.length),
  account: choiceSchema,
  signIn: choiceSchema,
  /** The key for themes that were published from this server. */
  'publisher?': 'string <= 1000',
}).onUndeclaredKey('reject');
type ThemesState = typeof stateSchema.infer;
type Asset = { id: string; data: Buffer };

export const isThemesState = (value: unknown): value is ThemesState => stateSchema.allows(value);
const isNothing = ({ theme, mode, scheme }: Choice) => theme === null && mode === null && scheme === null;

type Export = { state: ThemesState; assets: Asset[] };
/**
 * The installed themes, and what this account and the sign-in screen use. Nothing about other accounts. While nobody can tell
 * what is installed, `left` is true: such a backup must not say that there were no themes.
 */
export async function exportThemes(store: ThemeStoreService, ownerId: number): Promise<{ left: boolean; saved: Export | null; notes: string[] }> {
  const known = await store.installed();
  if (known.state === 'unknown') return { left: true, saved: null, notes: [`Themes are not in this backup. ${known.reason}`] };
  const notes: string[] = [];
  const themes: ListedTheme[] = [];
  const packages: Buffer[] = [];
  for (const theme of known.themes) {
    // Without its package a theme is only a name.
    const bytes = await store.readPackageFile(theme.digest).catch(() => null);
    if (!bytes) {
      notes.push(`${theme.name} ${theme.version} is not in this backup, because its files are damaged. Install it again, then make a new backup.`);
      continue;
    }
    themes.push(theme);
    packages.push(bytes);
  }
  const usable = (choice: Choice) => (choice.theme === null || themes.some(({ id }) => id === choice.theme) ? choice : noChoice);
  const [account, signIn] = [usable(await store.choice(ownerId)), usable(await store.choice('sign-in'))];
  const publisher = await store.publisher();
  if (!themes.length && isNothing(account) && isNothing(signIn) && !publisher) return { left: false, saved: null, notes };
  const all = Buffer.concat(packages);
  const pieces: string[] = [];
  const assets = new Map<string, Buffer>();
  for (let at = 0; at < all.length; at += pieceBytes) {
    const data = all.subarray(at, at + pieceBytes);
    const id = sha256Hex(data);
    pieces.push(id);
    assets.set(id, data);
  }
  const state = { formatVersion: 2 as const, pieces, themes, account, signIn, ...(publisher ? { publisher } : {}) };
  return { left: false, saved: { state, assets: [...assets].map(([id, data]) => ({ id, data })) }, notes };
}

type Target = { relative: string; data: Buffer };
const encode = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);

/** What was withdrawn on this server stays so, and what the backup says is added where nobody here has said anything since. */
function mergeRecord(record: ThemeRecord, themes: ListedTheme[]): ThemeRecord {
  const own = [...record.own];
  const stores = [...record.stores];
  for (const { id, version, withdrawn, origin } of themes) {
    if (!withdrawn) continue;
    if (withdrawn.by === 'catalogue' && origin) {
      if (record.stores.some(({ key }) => key === origin.store)) continue;
      let store = stores.find(({ key }) => key === origin.store);
      if (!store) {
        store = { key: origin.store, issue: 0, withdrawn: [] };
        stores.push(store);
      }
      store.withdrawn.push({ id, versions: [version], reason: withdrawn.reason });
      continue;
    }
    const entry = { id, ...(withdrawn.by === 'catalogue' ? { version } : {}), reason: withdrawn.reason };
    if (!own.some((known) => known.id === id && known.version === entry.version)) own.push(entry);
  }
  return { ...record, own, stores };
}

/**
 * The files that a restore has to write, and what it leaves out. A choice is written and never deleted, because a
 * missing one means that Sentinel reset the look meanwhile.
 */
export async function importThemes(store: ThemeStoreService, ownerId: number, saved?: Export): Promise<{ files: Target[]; notes: string[] }> {
  const choice = async (who: number | 'sign-in', next: Choice): Promise<Target[]> => {
    if (isNothing(next) && isNothing(await store.choice(who))) return [];
    return [{ relative: who === 'sign-in' ? 'themes/sign-in.json' : `themes/accounts/${who}.json`, data: encode(next) }];
  };
  // A backup without themes comes from somebody who used the Orbis look.
  if (!saved) return { files: await choice(ownerId, noChoice), notes: [] };
  const known = await store.installed();
  if (known.state === 'unknown') return { files: [], notes: [`Themes were not restored. ${known.reason}`] };
  // Otherwise a theme that comes back would be chosen for people who only had it before it was removed.
  await store.forgetLeftovers();
  const { state } = saved;
  const pieces = new Map(saved.assets.map(({ id, data }) => [id, data]));
  const all = Buffer.concat(state.pieces.map((id) => pieces.get(id) ?? Buffer.alloc(0)));
  const packages = new Map<string, Buffer>();
  const notes: string[] = [];
  const leaveOut = (theme: ListedTheme, why: string) => notes.push(`${theme.name} ${theme.version} was left out. ${why}`.slice(0, 400));
  let at = 0;
  for (const theme of state.themes) {
    const data = all.subarray(at, at + theme.bytes);
    at += theme.bytes;
    if (sha256Hex(data) !== theme.digest) throw new Error('A theme in this backup is damaged.');
    const found = await store.describe(data).catch(() => null);
    const refusal = !found || found.id !== theme.id || found.version !== theme.version ? 'This Orbis cannot read it.' : found.refusal;
    if (refusal) leaveOut(theme, refusal);
    else packages.set(theme.digest, data);
  }
  if (at !== all.length) throw new Error('The themes in this backup are not complete.');

  const themes = new Map(known.themes.map((theme) => [theme.id, theme]));
  const files: Target[] = [];
  const used = [state.account.theme, state.signIn.theme];
  // Whatever does not fit beside the themes of this server is left out, and what somebody uses comes first.
  for (const theme of [...state.themes].sort((a, b) => Number(used.includes(b.id)) - Number(used.includes(a.id)))) {
    const data = packages.get(theme.digest);
    if (!data) continue;
    const here = themes.get(theme.id);
    const other = here && here.digest !== theme.digest;
    // Somebody may have worked on it here, and only this server has that copy.
    if (other && here.source === 'file') {
      leaveOut(
        theme,
        `Version ${here.version}, which was installed here from a file, stays. Remove it and restore again to get the one from the backup.`,
      );
      continue;
    }
    if (other && !sameOrigin(here.origin, theme.origin)) {
      leaveOut(theme, 'The installed copy has a different or unknown store or publisher. Remove it first if you want to switch.');
      continue;
    }
    if (other && compareVersions(here.version, theme.version) > 0) {
      if (theme.source === 'file') leaveOut(theme, `The newer version ${here.version} is installed here.`);
      continue;
    }
    const total = [...themes.values()].reduce((sum, { bytes }) => sum + bytes, theme.bytes - (here?.bytes ?? 0));
    if (total > maximumStored || (!here && themes.size >= maximumThemes)) {
      leaveOut(theme, 'There is no room for it beside the themes of this server. Remove one, then restore again.');
      continue;
    }
    themes.set(theme.id, here?.digest === theme.digest ? here : theme);
    files.push({ relative: `themes/packs/${theme.digest}.orbis`, data });
  }
  const publisher = await store.publisher();
  if (state.publisher && publisher && publisher !== state.publisher)
    notes.push(
      'This server has its own key for publishing themes, so the one in the backup was not used. Themes published with that one cannot be updated from here.',
    );
  const list = [...themes.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(({ withdrawn: _withdrawn, ...theme }) => theme);
  const restoreChoice = (who: number | 'sign-in', value: ThemesState['account']) => {
    if (value.theme !== null) {
      const saved = state.themes.find(({ id }) => id === value.theme);
      if (!saved || themes.get(value.theme)?.digest !== saved.digest) {
        notes.push(
          `The theme for ${who === 'sign-in' ? 'sign-in' : 'your account'} stayed the same because the copy in the backup was not installed.`,
        );
        return [];
      }
    }
    return choice(who, { ...noChoice, ...value });
  };
  return {
    files: [
      ...files,
      ...(state.publisher && !publisher ? [{ relative: 'themes/publisher.json', data: Buffer.from(state.publisher) }] : []),
      {
        relative: 'themes/withdrawals.json',
        data: encode(
          mergeRecord(
            rememberOrigins(known.record, list),
            state.themes.filter(
              ({ id, digest, origin }) => themes.get(id)?.digest === digest && (!origin || sameOrigin(origin, themes.get(id)?.origin)),
            ),
          ),
        ),
      },
      { relative: 'themes/installed.json', data: encode({ version: 1, themes: list }) },
      ...(await restoreChoice(ownerId, state.account)),
      ...(await restoreChoice('sign-in', state.signIn)),
    ],
    notes,
  };
}
