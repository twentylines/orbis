import type { Palettes } from '@runtipi/common/schemas/theme/recolour';
import type { PaletteChange } from '@runtipi/common/schemas/colour-presets';
import type { PaletteMode } from '@runtipi/common/schemas/colour-palette';
import type { ThemeManifest } from '@runtipi/common/schemas/theme/manifest';
import type { Message } from '@runtipi/common/schemas/theme/messages';
import type {
  ThemeDelivery,
  ThemeGithubCode,
  ThemeGithubPoll,
  ThemeGithubState,
  ThemeSent,
  ThemeSubmission,
} from '@runtipi/common/schemas/theme/publishing';
import { limits } from '@runtipi/common/schemas/theme/basics';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { useAppContext } from '@/context/app-context';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { useWindowVisible } from '@/desktop/window-visibility';
import { noteOperator, useLook } from '../active-look';
import { orbisLook, readChoice, type LookAddress } from '../theme-choice';

type Offer = { version: string; sha256: string };
export type InstalledTheme = Pick<ThemeManifest, 'author'> & {
  id: string;
  name: string;
  version: string;
  description?: string;
  digest: string;
  schemes: { id: string; name: string }[];
  licence?: string;
  website?: string;
  screenshots: string[];
  bytes: number;
  source: 'file' | 'catalogue';
  withdrawn: string | null;
  problem: string | null;
  look: LookAddress | null;
  update: (Offer & { notes: string }) | null;
};
export type StoreTheme = {
  id: string;
  name: string;
  author?: string;
  licence?: string;
  description?: string;
  screenshots: string[];
  installed: string | null;
  newest: (Offer & { date: string; notes: string; bytes: number; engine: string; orbis?: string }) | null;
  problem: string | null;
};
export type ThemeColours = {
  digest: string;
  isCopy: boolean;
  hasColours: boolean;
  modes: PaletteMode[];
  palettes: Palettes;
  usual: Palettes;
};
type Finding = { file: string; line: number; text: string; what: string };
/** Everything that would be public. `digest` stands for exactly this. */
export type ThemeToPublish = {
  id: string;
  name: string;
  version: string;
  previous: string | null;
  publisher?: { name: string };
  licence?: string;
  notes: string;
  size: number;
  files: { name: string; bytes: number }[];
  pictures: string[];
  left: string[];
  stays: string;
  found: Finding[];
  problems: string[];
  hints: string[];
  digest: string;
  /** The GitHub account that sends it. */
  login?: string | null;
  /** The AI app that asks for it. */
  by?: string;
};
export type ThemePublishing = {
  available: boolean;
  damagedKey: boolean;
  sent: ThemeSent[];
  waiting: { id: string; by: string }[];
  themes: { id: string; name: string; versions: { version: string; withdrawn: string | null }[] }[];
};
type Installed = { manage: boolean; problem: string | null; themes: InstalledTheme[] };
type Store = { available: boolean; problem: string | null; themes: StoreTheme[] };

/** What the checker found is kept beside the first sentence of it. */
export type Replacement = Pick<InstalledTheme, 'id' | 'name' | 'version' | 'source' | 'digest'>;
export class ThemeRefused extends Error {
  constructor(
    message: string,
    readonly messages: Message[],
    readonly installed?: Replacement,
    readonly status?: number,
  ) {
    super(message);
  }
}

async function reach(path: string, init: RequestInit = {}) {
  const response = await dashboardFetch(`/api/themes${path}`, { credentials: 'same-origin', cache: 'no-store', ...init });
  if (response.ok) return response;
  const problem = (await response.json().catch(() => null)) as { message?: unknown; messages?: unknown; installed?: Replacement } | null;
  const message = typeof problem?.message === 'string' ? problem.message : 'The server did not answer. Try again.';
  throw new ThemeRefused(message, Array.isArray(problem?.messages) ? (problem.messages as Message[]) : [], problem?.installed, response.status);
}
const ask = async <Answer>(path: string, init?: RequestInit) => (await (await reach(path, init)).json()) as Answer;

export const themesKey = ['themes'];
const all = themesKey;
export const checkThemeUpdates = async (client: QueryClient) => {
  await reach('/catalogue?refresh=1');
  await client.invalidateQueries({ queryKey: all });
};
export function useInstalledThemes() {
  const { user } = useAppContext();
  const enabled = useWindowVisible();
  return useQuery({
    queryKey: [...all, 'installed', user.id],
    queryFn: async ({ signal }) => {
      const installed = await ask<Installed>('', { signal });
      noteOperator(installed.manage);
      return installed;
    },
    enabled,
    staleTime: 30_000,
  });
}
export function useStoreThemes() {
  const { user } = useAppContext();
  const enabled = useWindowVisible() && user.operator;
  const client = useQueryClient();
  const refresh = useRef(false);
  const query = useQuery({
    queryKey: [...all, 'store', user.id],
    queryFn: async ({ signal }) => {
      const path = refresh.current ? '/catalogue?refresh=1' : '/catalogue';
      refresh.current = false;
      const result = await ask<Store>(path, { signal });
      void client.invalidateQueries({ queryKey: [...all, 'installed', user.id] });
      return result;
    },
    enabled,
    staleTime: 60_000,
  });
  return {
    ...query,
    refresh: () => {
      refresh.current = true;
      return query.refetch();
    },
  };
}
/** What this server publishes in the theme store, and what waits there. */
export function useThemePublishing(manages: boolean) {
  const { user } = useAppContext();
  const enabled = useWindowVisible() && manages;
  return useQuery({
    queryKey: [...all, 'publishing', user.id],
    queryFn: ({ signal }) => ask<ThemePublishing>('/publishing', { signal }),
    enabled,
    staleTime: 60_000,
  });
}
/** The GitHub account that sends themes to the store. Only the owner of the server has one. */
export function useThemeGithub(enabled = true) {
  const { user } = useAppContext();
  const visible = useWindowVisible();
  return useQuery({
    queryKey: [...all, 'github', user.id],
    queryFn: ({ signal }) => ask<ThemeGithubState>('/publishing/github', { signal }),
    enabled: enabled && visible && user.operator,
    staleTime: 60_000,
    retry: false,
  });
}

/** What a theme paints with. Nobody asks for it unless its colours can be changed here. */
export function useThemeColours(theme: InstalledTheme | undefined) {
  const { user } = useAppContext();
  const enabled = useWindowVisible() && Boolean(theme);
  return useQuery({
    queryKey: [...all, 'colours', user.id, theme?.id, theme?.digest],
    queryFn: ({ signal }) => ask<ThemeColours>(`/${encodeURIComponent(theme?.id ?? '')}/colours`, { signal }),
    enabled,
    staleTime: 60_000,
  });
}

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
});
/** One package, the files of a folder by their paths, or texts by their paths. */
export type SentTheme = File | [path: string, file: File][] | Record<string, string>;
function parcel(theme: SentTheme): RequestInit {
  if (!(theme instanceof File) && !Array.isArray(theme)) return send('POST', { files: theme });
  const body = new FormData();
  for (const [name, file] of theme instanceof File ? [['package', theme] as const] : theme) body.append(name, file);
  return { method: 'POST', body };
}

/** What is hidden in a folder, such as the history of git, is no part of the theme. */
export function filesOfFolder(files: Iterable<File>): [string, File][] {
  const own = [...files]
    .map((file): [string, File] => [file.webkitRelativePath.split('/').slice(1).join('/'), file])
    .filter(([path]) => path && !path.split('/').some((name) => name.startsWith('.')));
  if (!own.some(([path]) => path === 'theme.json')) throw new ThemeRefused('This folder has no theme.json. Choose the folder of one theme.', []);
  const size = own.reduce((total, [, { size }]) => total + size, 0);
  if (own.length > limits.files || size > limits.folderBytes)
    throw new ThemeRefused(`A theme can have ${limits.files} files and ${limits.folderBytes / 1024 / 1024} MB. This folder has more.`, []);
  return own;
}

export const themeRequests = {
  add: (theme: SentTheme, replace?: string) =>
    ask<{ theme: { id: string; name: string; version: string; digest: string }; withdrawn?: string }>(
      replace ? `?replace=${encodeURIComponent(replace)}` : '',
      parcel(theme),
    ),
  pack: async ({ id, version }: InstalledTheme): Promise<[name: string, contents: Blob]> => [
    `${id}-${version}.zip`,
    await (await reach(`/packages/${encodeURIComponent(id)}`)).blob(),
  ],
  download: async (theme: InstalledTheme) => {
    const { saveFile } = await import('@/lib/save-file');
    saveFile(...(await themeRequests.pack(theme)));
  },
  approve: (id: string, digest: string, replace?: string) =>
    ask<unknown>(`/drafts/${encodeURIComponent(id)}/approve`, send('POST', { digest, replace })),
  install: (id: string, offer: Offer | null) => {
    if (!offer) throw new ThemeRefused('The offer changed. Review the current version before installing it.', []);
    return ask<unknown>(`/catalogue/${encodeURIComponent(id)}`, send('POST', { version: offer.version, sha256: offer.sha256 }));
  },
  allow: (id: string) => ask<unknown>(`/${encodeURIComponent(id)}/withdrawn`, send('PUT', { reason: null })),
  repair: () => ask<unknown>('/repair', send('POST')),
  remove: (id: string) => ask<unknown>(`/${encodeURIComponent(id)}`, send('DELETE')),
  copy: (id: string, scheme: string | null) => ask<{ id: string; name: string }>(`/${encodeURIComponent(id)}/copy`, send('POST', { scheme })),
  recolour: (id: string, colours: PaletteChange) => ask<ThemeColours>(`/${encodeURIComponent(id)}/colours`, send('PUT', { colours })),
};

const publishing = (id: string, action = '') => `/publishing/${encodeURIComponent(id)}${action}`;
export const publishRequests = {
  prepare: (id: string, notes?: string) => ask<ThemeToPublish>(publishing(id, '/prepare'), send('POST', { notes })),
  asked: (id: string) => ask<ThemeToPublish>(publishing(id, '/request')),
  decline: (id: string) => ask<unknown>(publishing(id, '/request'), send('DELETE')),
  publish: ({ id, digest }: ThemeToPublish, notes: string, personal: boolean) =>
    ask<ThemeDelivery & { next: string | null }>(publishing(id), send('POST', { digest, notes, personal })),
  withdraw: (id: string, reason: string) => ask<ThemeDelivery>(publishing(id, '/withdraw'), send('POST', { reason })),
  file: async ({ digest }: ThemeSubmission) => (await reach(`/publishing/files/${digest}`)).blob(),
  newKey: () => ask<unknown>('/publishing/key/replace', send('POST')),
};
export const githubRequests = {
  connect: () => ask<ThemeGithubCode>('/publishing/github/connect', send('POST')),
  poll: () => ask<ThemeGithubPoll>('/publishing/github/poll', send('POST')),
  disconnect: () => ask<{ revoke: string }>('/publishing/github', send('DELETE')),
};

export const usable = (theme: InstalledTheme) => Boolean(theme.look) && !theme.withdrawn;

/** The theme that is on the screen now. Null is the look of Orbis. */
export function useShownTheme() {
  const look = useLook();
  return look?.theme ? { id: look.id, name: look.theme.name, scheme: look.theme.scheme } : null;
}

async function wear(theme: InstalledTheme, scheme: string | null = null) {
  if (!theme.look || theme.withdrawn) throw new Error(theme.withdrawn ?? theme.problem ?? 'This theme cannot be used.');
  const { wearLook } = await import('../loader/theme-loader');
  return wearLook({ theme: theme.id, mode: null, scheme, look: theme.look });
}

const refusalOf = (error: unknown) =>
  error instanceof ThemeRefused
    ? error
    : new ThemeRefused(error instanceof Error && error.message ? error.message : 'Nothing was changed. Try again.', []);

/** One change after the other. Whatever fails, nothing changed and `problem` says why. */
export function useThemeChanges() {
  const { user } = useAppContext();
  const client = useQueryClient();
  const running = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<ThemeRefused | null>(null);
  const run = useCallback(
    async (name: string, change: () => Promise<unknown>) => {
      if (running.current) return false;
      running.current = true;
      setBusy(name);
      setProblem(null);
      try {
        await change();
        return true;
      } catch (error) {
        setProblem(refusalOf(error));
        return false;
      } finally {
        running.current = false;
        setBusy(null);
        void client.invalidateQueries({ queryKey: all });
      }
    },
    [client],
  );
  /** Null is the look of Orbis. Another choice may follow before this one is there. */
  const use = useCallback(async (theme: InstalledTheme | null, scheme: string | null = null) => {
    setProblem(null);
    try {
      if (theme) await wear(theme, scheme);
      else await (await import('../loader/theme-loader')).wearLook({ ...orbisLook, look: null });
    } catch (error) {
      setProblem(refusalOf(error));
    }
  }, []);
  /** Gets the newest version when there is one to get, then puts the theme on. */
  const install = useCallback(
    (theme: InstalledTheme | StoreTheme, offer: Offer | null) =>
      run(`install ${theme.id}`, async () => {
        if (offer) await themeRequests.install(theme.id, offer);
        const known = await client.fetchQuery({ queryKey: [...all, 'installed', user.id], queryFn: () => ask<Installed>(''), staleTime: 0 });
        const here = known.themes.find(({ id }) => id === theme.id);
        if (!here) throw new Error(known.problem ?? 'The theme was not installed. Try again.');
        return wear(here);
      }),
    [client, run, user.id],
  );
  /** A copy with the colours that are on the screen, which can be changed. The theme it comes from stays. */
  const copy = useCallback(
    (theme: InstalledTheme, scheme: string | null) =>
      run(`copy ${theme.id}`, async () => {
        const { id } = await themeRequests.copy(theme.id, scheme);
        const known = await client.fetchQuery({ queryKey: [...all, 'installed', user.id], queryFn: () => ask<Installed>(''), staleTime: 0 });
        const made = known.themes.find((one) => one.id === id);
        if (!made) throw new Error(known.problem ?? 'The copy was not made. Try again.');
        await wear(made);
      }),
    [client, run, user.id],
  );
  /** A theme that is on the screen changes at once. */
  const update = useCallback(
    (theme: InstalledTheme, isShown: boolean) =>
      run(`update ${theme.id}`, async () => {
        await themeRequests.install(theme.id, theme.update);
        if (isShown) await followNow();
      }),
    [run],
  );
  return { busy, problem, run, use, install, copy, update };
}

/** A change on the server that concerns the theme on the screen shows at once, not at the next visit. */
export async function followNow() {
  const [choice, { followChoice }] = await Promise.all([readChoice('mine'), import('../loader/theme-loader')]);
  await followChoice(choice, { who: 'mine', signal: AbortSignal.timeout(20_000) });
}
