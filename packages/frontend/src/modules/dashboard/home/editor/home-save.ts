import { refusal, requestJson } from '@/lib/dashboard-json';
import { preferenceChangeEvent } from '@/desktop/appearance-cache';
import { isPreferences, normaliseWorkspace, useDesktopPreferences, type WorkspacePreferences } from '@/desktop/preferences';
import type { HomeView } from '@/desktop/workspace-layout';
import { useWidgetPlace } from '@/modules/widgets/widget-data';
import type { WidgetPlaceContent } from '@runtipi/common/schemas/widgets';
import type { HomeDraft } from '../home-content';

export type SavedHome = { workspace: WorkspacePreferences; places: WidgetPlaceContent };
/** What a save wanted to write, and what was there before it. */
export type HalfSaved = { before: SavedHome; sent: SavedHome };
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

/** Home is kept in two places on the server. Both are compared with what the editor began with before anything is written. */
export function useHomeSave() {
  const { commit } = useDesktopPreferences();
  const { newest, send } = useWidgetPlace('home');
  const read = async (): Promise<SavedHome> => {
    const [places, preferences] = await Promise.all([
      newest(),
      requestJson('/api/desktop-preferences', { timeout: 20_000, refused: refusal, unreadable: 'Orbis did not answer. Try again.' }),
    ]);
    if (!isPreferences(preferences)) throw new Error('Orbis did not answer. Try again.');
    return { places, workspace: normaliseWorkspace(preferences.workspace) };
  };
  const sendWorkspace = (workspace: WorkspacePreferences, server: WorkspacePreferences) => commit({ workspace }, { workspace: server });
  return {
    read,
    sendWidgets: send,
    sendWorkspace,
    /** Takes back what a save that did not finish has written. What somebody else has changed since stays. */
    takeBack: async ({ before, sent }: HalfSaved) => {
      const server = await read();
      if (textOf(server.places) === textOf(sent.places) && textOf(sent.places) !== textOf(before.places)) await send(before.places);
      const [now, ours, old] = [server.workspace, sent.workspace, before.workspace].map((one) => new Map<string, unknown>(Object.entries(one)));
      if (!now || !ours || !old) return;
      const next = new Map(now);
      for (const key of new Set([...ours.keys(), ...old.keys()])) {
        if (textOf(now.get(key)) !== textOf(ours.get(key))) continue;
        if (old.has(key)) next.set(key, old.get(key));
        else next.delete(key);
      }
      const workspace = Object.fromEntries(next) as WorkspacePreferences;
      if (textOf(workspace) !== textOf(server.workspace)) await sendWorkspace(workspace, server.workspace);
    },
    /** Lets the page show what the server holds. Nothing is written. */
    refresh: () => {
      void newest().catch(() => undefined);
      window.dispatchEvent(new Event(preferenceChangeEvent));
    },
  };
}
