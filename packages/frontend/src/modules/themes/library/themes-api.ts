import type { ThemeManifest } from '@runtipi/common/schemas/theme/manifest';
import type { Message } from '@runtipi/common/schemas/theme/messages';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { useAppContext } from '@/context/app-context';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useLook } from '../active-look';
import { orbisLook, readChoice, type LookAddress, type SentChoice } from '../theme-choice';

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
type Installed = { manage: boolean; problem: string | null; themes: InstalledTheme[] };
type Store = { available: boolean; problem: string | null; themes: StoreTheme[] };

/** What the checker found is kept beside the first sentence of it. */
type Replacement = Pick<InstalledTheme, 'id' | 'name' | 'version' | 'source' | 'digest'>;
export class ThemeRefused extends Error {
  constructor(
    message: string,
    readonly messages: Message[],
    readonly installed?: Replacement,
  ) {
    super(message);
  }
}

async function ask<Answer>(path: string, init: RequestInit = {}): Promise<Answer> {
  const response = await dashboardFetch(`/api/themes${path}`, { credentials: 'same-origin', cache: 'no-store', ...init });
  if (response.ok) return (await response.json()) as Answer;
  const problem = (await response.json().catch(() => null)) as { message?: unknown; messages?: unknown; installed?: Replacement } | null;
  const message = typeof problem?.message === 'string' ? problem.message : 'The server did not answer. Try again.';
  throw new ThemeRefused(message, Array.isArray(problem?.messages) ? (problem.messages as Message[]) : [], problem?.installed);
}

const all = ['themes'];
export function useInstalledThemes() {
  const { user } = useAppContext();
  const enabled = useWindowVisible();
  return useQuery({
    queryKey: [...all, 'installed', user.id],
    queryFn: ({ signal }) => ask<Installed>('', { signal }),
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
export function useSignInTheme(enabled: boolean) {
  const { user } = useAppContext();
  return useQuery({ queryKey: [...all, 'sign-in', user.id], queryFn: ({ signal }) => readChoice('sign-in', signal), enabled, staleTime: 30_000 });
}

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
});
export const themeRequests = {
  add: (file: File, replace?: string) => {
    const body = new FormData();
    body.append('package', file);
    return ask<{ theme: { name: string; version: string }; withdrawn?: string }>(replace ? `?replace=${encodeURIComponent(replace)}` : '', {
      method: 'POST',
      body,
    });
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
  signIn: (choice: SentChoice) => ask<unknown>('/sign-in', send('PUT', choice)),
};

export const usable = (theme: InstalledTheme) => Boolean(theme.look) && !theme.withdrawn;

/** The theme that is on the screen now. Null is the look of Orbis. */
export function useShownTheme() {
  const look = useLook();
  return look?.theme ? { id: look.id, name: look.theme.name, scheme: look.theme.scheme } : null;
}

/** One change after the other. Whatever fails, nothing changed and `problem` says why. */
export function useThemeChanges() {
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
        setProblem(
          error instanceof ThemeRefused
            ? error
            : new ThemeRefused(error instanceof Error && error.message ? error.message : 'Nothing was changed. Try again.', []),
        );
        return false;
      } finally {
        running.current = false;
        setBusy(null);
        void client.invalidateQueries({ queryKey: all });
      }
    },
    [client],
  );
  /** Shows a theme and asks whether to keep it. Null goes back to the look of Orbis. */
  const use = useCallback(
    (theme: InstalledTheme | null, scheme: string | null = null) =>
      run(theme?.id ?? 'orbis', async () => {
        const loader = await import('../loader/theme-loader');
        if (!theme) return loader.tryLook({ ...orbisLook, look: null });
        if (!theme.look) throw new Error(theme.problem ?? 'This theme cannot be used.');
        return loader.tryLook({ theme: theme.id, mode: null, scheme, look: theme.look });
      }),
    [run],
  );
  return { busy, problem, run, use, clear: () => setProblem(null) };
}

/** A change on the server that concerns the theme on the screen shows at once, not at the next visit. */
export async function followNow() {
  const [choice, { followChoice }] = await Promise.all([readChoice('mine'), import('../loader/theme-loader')]);
  await followChoice(choice, { who: 'mine', signal: AbortSignal.timeout(20_000) });
}
