import { refusal, sendJson } from '@/lib/dashboard-json';
import { preferenceChangeEvent } from '@/desktop/appearance-cache';
import { isPreferences, normaliseWorkspace, useDesktopPreferences, type WorkspacePreferences } from '@/desktop/preferences';
import type { HomeView } from '@/desktop/workspace-layout';
import { useWidgetPlace } from '@/modules/widgets/widget-data';
import type { WidgetPlaceContent } from '@runtipi/common/schemas/widgets';
import type { HomeDraft } from '../home-content';

export type SavedHome = { workspace: WorkspacePreferences; places: WidgetPlaceContent };
/** The two parts as they are saved, and the name of that arrangement. */
export type ServerHome = SavedHome & { revision?: string | undefined };
/** What a part was before the first save, the last contents that were surely written, and those whose answer never came. */
type HalfSaved<T> = { before: T; sent: T[] };
export type HalfSavedHome = { [Part in keyof SavedHome]?: HalfSaved<SavedHome[Part]> };
type Kept = { view: HomeView; columns: number; base: string; draft: HomeDraft };

const ordered = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(ordered)
    : value && typeof value === 'object'
      ? Object.entries(value)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, entry]) => [key, ordered(entry)])
      : value;
/** The same contents give the same text, whatever order the server wrote them in. */
export const textOf = (value: unknown) => JSON.stringify(ordered(value));

const keptKey = (userId: number) => `orbis-home-draft-v1:${userId}`;
/** Work that a closed tab left behind. It is offered again only on the very Home it was made from. */
export function keptDraft(userId: number, view: HomeView, columns: number, base: SavedHome): HomeDraft | undefined {
  try {
    const kept = JSON.parse(localStorage.getItem(keptKey(userId)) ?? 'null') as Kept | null;
    return kept?.view === view && kept.columns === columns && kept.base === textOf(base) ? kept.draft : undefined;
  } catch {
    return undefined;
  }
}
export function keepDraft(userId: number, kept: (Omit<Kept, 'base'> & { base: SavedHome }) | null) {
  try {
    if (kept) localStorage.setItem(keptKey(userId), JSON.stringify({ ...kept, base: textOf(kept.base) }));
    else localStorage.removeItem(keptKey(userId));
  } catch {
    // Without storage the work lasts as long as the page.
  }
}

const statusOf = (error: unknown) => (error as { status?: number }).status ?? 0;
export const changedMeanwhile = (error: unknown) => statusOf(error) === 412;
/** The server said no, so surely nothing was written. After any other failure it may have been. */
export const wasRefused = (error: unknown) => statusOf(error) >= 400 && statusOf(error) < 500;

/** Home is kept in two places on the server. Both are compared with what the editor began with before anything is written. */
export function useHomeSave() {
  const { commit } = useDesktopPreferences();
  const { newest, send } = useWidgetPlace('home');
  const readWorkspace = async () => {
    const response = await sendJson('/api/desktop-preferences', { timeout: 20_000 });
    if (!response.ok) throw await refusal(response);
    const preferences: unknown = await response.json().catch(() => null);
    if (!isPreferences(preferences)) throw new Error('Orbis did not answer. Try again.');
    return { workspace: normaliseWorkspace(preferences.workspace), revision: response.headers.get('X-Orbis-Workspace-Revision') ?? undefined };
  };
  const read = async (): Promise<ServerHome> => {
    const [places, arrangement] = await Promise.all([newest(), readWorkspace()]);
    return { places, ...arrangement };
  };
  const sendWorkspace = (workspace: WorkspacePreferences, { workspace: server, revision }: ServerHome) =>
    commit({ workspace }, { workspace: server }, revision);
  const takeBack = async ({ places, workspace: arrangement }: HalfSavedHome) => {
    const server = await read();
    if (places?.sent.some((sent) => textOf(sent) === textOf(server.places)) && textOf(places.before) !== textOf(server.places))
      await send(places.before);
    if (!arrangement) return;
    const entries = (one: WorkspacePreferences) => new Map<string, unknown>(Object.entries(one));
    const [now, old, ours] = [entries(server.workspace), entries(arrangement.before), arrangement.sent.map(entries)];
    const next = new Map(now);
    for (const key of new Set([now, old, ...ours].flatMap((one) => [...one.keys()]))) {
      if (!ours.some((sent) => textOf(sent.get(key)) === textOf(now.get(key)))) continue;
      if (old.has(key)) next.set(key, old.get(key));
      else next.delete(key);
    }
    const workspace = Object.fromEntries(next) as WorkspacePreferences;
    if (textOf(workspace) !== textOf(server.workspace)) await sendWorkspace(workspace, server);
  };
  return {
    read,
    sendWidgets: send,
    sendWorkspace,
    /** Takes back what a save that did not finish has written. What somebody else has changed since stays. */
    takeBack: (half: HalfSavedHome) =>
      takeBack(half).catch((error) => {
        if (!changedMeanwhile(error)) throw error;
        return takeBack(half);
      }),
    /** Lets the page show what the server holds. Nothing is written. */
    refresh: () => {
      void newest().catch(() => undefined);
      window.dispatchEvent(new Event(preferenceChangeEvent));
    },
  };
}
