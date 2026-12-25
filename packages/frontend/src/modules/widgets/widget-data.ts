import type { TemplateScope } from '@runtipi/common/schemas/template-view';
import {
  sourceInfo,
  sourcesFor,
  type WidgetContent,
  type WidgetEntry,
  type WidgetPlace,
  type WidgetPlaceContent,
  type WidgetReading,
  type WidgetSourceName,
} from '@runtipi/common/schemas/widgets';
import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import { queryOptions, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { requestJson } from '@/lib/dashboard-json';

/** The server says what is wrong in words for people. Only when it says nothing, this does. */
export async function refusal(response: Response) {
  const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
  const message = typeof body?.message === 'string' && /\s/.test(body.message) ? body.message : 'Orbis did not answer. Try again.';
  return Object.assign(new Error(message), { status: response.status });
}
const read = <Answer>(url: string, signal: AbortSignal, timeout = 20_000) =>
  requestJson(url, { signal, timeout, refused: refusal, unreadable: 'Orbis did not answer. Try again.' }) as Promise<Answer>;

export const widgetListKey = ['widgets'] as const;
export const useWidgetList = (enabled = true) =>
  useQuery({
    queryKey: widgetListKey,
    queryFn: ({ signal }) => read<{ widgets: WidgetEntry[]; manage: boolean }>('/api/widgets', signal),
    enabled: useWindowVisible() && enabled,
    staleTime: 60_000,
  });

export const useWidgetContent = (id: string) =>
  useQuery({
    queryKey: ['widgets', 'content', id],
    queryFn: ({ signal }) => read<WidgetContent & { digest: string }>(`/api/widgets/own/${encodeURIComponent(id)}`, signal),
    staleTime: 5 * 60_000,
    retry: false,
  });

const placesKey = ['widgets', 'places'] as const;
type Places = Partial<Record<WidgetPlace, WidgetPlaceContent>>;
const nothing: WidgetPlaceContent = { widgets: [] };

/** Kept in the browser too, so Home opens with its widgets in place instead of moving everything a moment later. */
const placesCache = (userId: number) => `orbis-widget-places-v1:${userId}`;
function cachedPlaces(userId: number): Places | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(placesCache(userId)) ?? 'null');
    return value && typeof value === 'object' && Object.values(value).every((place) => Array.isArray(place?.widgets)) ? (value as Places) : undefined;
  } catch {
    return undefined;
  }
}

/** The widgets this account has put somewhere, and a way to change them. */
export function useWidgetPlace(place: WidgetPlace) {
  const client = useQueryClient();
  const { user } = useAppContext();
  const places = useQuery({
    queryKey: placesKey,
    queryFn: async ({ signal }) => (await read<{ places: Places }>('/api/widgets/places', signal)).places,
    staleTime: 5 * 60_000,
    placeholderData: () => cachedPlaces(user.id),
  });
  const { data, isPlaceholderData } = places;
  useEffect(() => {
    if (!data || isPlaceholderData) return;
    try {
      localStorage.setItem(placesCache(user.id), JSON.stringify(data));
    } catch {
      // Without storage the widgets come a moment later.
    }
  }, [data, isPlaceholderData, user.id]);
  const save = useMutation({
    meta: { invalidates: false },
    // One after the other, so a slow answer cannot bring an older arrangement back.
    scope: { id: `widget-place-${place}` },
    mutationFn: (content: WidgetPlaceContent) =>
      requestJson(`/api/widgets/places/${place}`, { method: 'PUT', body: content, timeout: 20_000, refused: refusal }),
    onMutate: async (content) => {
      await client.cancelQueries({ queryKey: placesKey });
      const before = client.getQueryData<Places>(placesKey);
      client.setQueryData<Places>(placesKey, { ...before, [place]: content });
    },
    onError: () => client.invalidateQueries({ queryKey: placesKey }),
  });
  /** Changing a list that was never read would drop what is in it. */
  return { content: data?.[place] ?? nothing, ready: Boolean(data) && !isPlaceholderData, save };
}

/**
 * One request per source and turn for the whole browser window, however many widgets show it. Nothing is asked while the
 * window is hidden or no such widget is on the page.
 */
export const sourceOptions = (key: readonly string[], url: string, every: number, enabled: boolean) =>
  queryOptions({
    queryKey: ['widget-source', ...key],
    queryFn: async ({ signal }) => {
      // Reading the limits of the AI tools can take a while on a busy server.
      const answer = await read<WidgetReading | { reading: WidgetReading | null }>(url, signal, 60_000);
      return 'reading' in answer ? answer.reading : answer;
    },
    enabled,
    staleTime: every * 900,
    refetchInterval: every * 1000,
    refetchIntervalInBackground: false,
    retry: false,
  });

/** The clock moves at the start of a minute and stands still while nobody looks. */
export function useMinute(enabled: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      const time = Date.now();
      setNow(time);
      timer = setTimeout(next, 60_000 - (time % 60_000) + 20);
    };
    next();
    return () => clearTimeout(timer);
  }, [enabled]);
  return now;
}

type Sources = { data?: WidgetReading | null | undefined; error: Error | null; isPending: boolean };
export type WidgetState = { state: 'loading' | 'ready' | 'stale' | 'failed' | 'unavailable'; reason?: string; at?: number };

/** One answer for a widget that reads several sources: it is as good as its worst source, and shows whatever there is. */
export function combineReadings(sources: readonly Sources[]): WidgetState & Pick<TemplateScope, 'values' | 'lists'> {
  const readings = sources.map(({ data, error }): WidgetReading | null | undefined => {
    if (!error) return data;
    const reason = error.message;
    const usable = data && Object.keys(data.values).length + Object.keys(data.lists).length > 0;
    return usable
      ? { ...data, state: 'stale', reason }
      : { state: (error as { status?: number }).status === 403 ? 'unavailable' : 'failed', reason, at: null, every: 0, values: {}, lists: {} };
  });
  const values = Object.assign({}, ...readings.map((reading) => reading?.values));
  const lists = Object.assign({}, ...readings.map((reading) => reading?.lists));
  const found = readings.filter((reading) => reading !== null);
  const known = found.filter((reading) => reading !== undefined);
  const shows = known.some(({ state }) => state === 'ready' || state === 'stale');
  if (found.length && known.length < found.length && !shows) return { state: 'loading', values, lists };
  const problem =
    known.find(({ state }) => state === 'failed') ??
    known.find(({ state }) => state === 'stale') ??
    known.find(({ state }) => state === 'unavailable');
  if (!problem) return { state: 'ready', values, lists };
  const details = { ...(problem.reason && { reason: problem.reason }), ...(problem.at && { at: problem.at }), values, lists };
  if (!shows) return { state: problem.state, ...details };
  // Part of it is missing, but the rest is current. The template says itself what it does without a value.
  return problem.state === 'unavailable' ? { state: 'ready', values, lists } : { state: 'stale', ...details };
}

/** Everything the template of a widget may name, kept current while somebody looks. */
export function useWidgetScope(content: WidgetContent, size: WidgetSize): WidgetState & { scope: TemplateScope } {
  const visible = useWindowVisible();
  const { user } = useAppContext();
  const { id, data, source } = content.manifest;
  const names = useMemo(() => sourcesFor(data), [data]);
  const readings = useQueries({
    queries: [
      ...names
        .filter((name): name is Exclude<WidgetSourceName, 'viewer'> => name !== 'viewer')
        .map((name) => sourceOptions([name], `/api/widgets/sources/${name}`, sourceInfo(name).every, visible)),
      ...(source ? [sourceOptions(['own', id], `/api/widgets/own/${encodeURIComponent(id)}/data`, source.every, visible)] : []),
    ],
    combine: combineReadings,
  });
  const viewer = names.includes('viewer');
  const now = useMinute(viewer && visible);
  const { values, lists, ...state } = readings;
  const scope = useMemo(
    () => ({
      types: content.types,
      lists,
      values: { ...(viewer ? { 'clock.time': now, 'clock.date': now, 'user.name': user.username } : {}), ...values, 'widget.size': size },
    }),
    [content.types, lists, now, size, user.username, values, viewer],
  );
  return { ...state, scope };
}
