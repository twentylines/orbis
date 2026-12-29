import { type Attention, attentionOf, createFormat, pickedValues, type TemplateScope } from '@runtipi/common/schemas/template-view';
import type { WidgetManifest } from '@runtipi/common/schemas/theme/manifest';
import { type WidgetSize, widgetSizes } from '@runtipi/common/schemas/theme/basics';
import { ownPrefix } from '@runtipi/common/schemas/theme/basics';
import {
  type ApprovedWidget,
  sourceInfo,
  sourcesFor,
  type WidgetEntry,
  type WidgetPlace,
  type WidgetPlaceContent,
  type WidgetPlacement,
  type WidgetPlaces,
  type WidgetReading,
  type WidgetSourceName,
  type WidgetValue,
  widgetPlaces,
} from '@runtipi/common/schemas/widgets';
import { type QueryClient, queryOptions, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useAppContext } from '@/context/app-context';
import { PastTime } from '@/desktop/past-time';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { refusal, requestJson } from '@/lib/dashboard-json';
import { useLook } from '@/modules/themes/active-look';

/** The server refused it or no longer has it. What was read before is not for this person any more. */
const isWithdrawn = (error: Error | null) => [401, 403, 404, 410].includes((error as { status?: number } | null)?.status ?? 0);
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

const contentKey = (id: string) => ['widgets', 'content', id] as const;
const contentOptions = (id: string) =>
  queryOptions({
    queryKey: contentKey(id),
    queryFn: ({ signal }) => read<ApprovedWidget>(`/api/widgets/own/${encodeURIComponent(id)}`, signal),
    staleTime: 5 * 60_000,
    retry: false,
  });
export function useWidgetContent(id: string) {
  const { data, error } = useQuery(contentOptions(id));
  return { data: isWithdrawn(error) ? undefined : data, error };
}

export const placesKey = ['widgets', 'places'] as const;
type Places = Partial<Record<WidgetPlace, WidgetPlaceContent>>;
export type LoadedPlaces = { places: Places; revisions: Partial<WidgetPlaces['revisions']> };
const nothing: WidgetPlaceContent = { widgets: [] };

/** Kept in the browser too, so Home opens with its widgets in place instead of moving everything a moment later. */
const placesCache = (userId: number) => `orbis-widget-places-v1:${userId}`;
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isPlacement = (value: unknown): value is WidgetPlacement =>
  record(value) && typeof value.key === 'string' && typeof value.widget === 'string' && widgetSizes.some((size) => size === value.size);
/** The storage of a browser can hold anything. Only what has the right shape is drawn. */
export function cachedPlaces(userId: number): Places | undefined {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(placesCache(userId)) ?? 'null');
    if (!record(stored)) return undefined;
    return Object.fromEntries(
      widgetPlaces.flatMap((place) => {
        const content = stored[place];
        if (!record(content) || !Array.isArray(content.widgets)) return [];
        const { order } = content;
        const known = Array.isArray(order) && order.every((item) => typeof item === 'string');
        return [[place, { widgets: content.widgets.filter(isPlacement), ...(known && { order }) }]];
      }),
    );
  } catch {
    return undefined;
  }
}

/**
 * One change and the state it was made from: the revision on the screen, or what an earlier change that is still on its way
 * will make of it. Whatever is read meanwhile does not count, because the person had not seen it.
 */
type PlaceChange = { content: WidgetPlaceContent; base: string | undefined; after?: PlaceChange; revision?: string; refused?: true };
const underway = new WeakMap<object, Partial<Record<WidgetPlace, PlaceChange>>>();
const changedElsewhere = (message = 'They were changed in another window meanwhile. This is how they are now.') =>
  Object.assign(new Error(message), { status: 412 });

/** One widget in its place. A place that folds it away still knows its name, its sizes and whether it needs somebody. */
export type PlacedWidget = WidgetPlacement & { name: string; sizes: readonly WidgetSize[]; attention: Attention };

/** The widgets this account has put somewhere, and a way to change them. `drawn` are the ones to describe while they are not saved yet. */
export function useWidgetPlace(place: WidgetPlace, drawn?: WidgetPlacement[]) {
  const client = useQueryClient();
  const { user } = useAppContext();
  const places = useQuery<LoadedPlaces>({
    queryKey: placesKey,
    queryFn: ({ signal }) => read<LoadedPlaces>('/api/widgets/places', signal),
    staleTime: 5 * 60_000,
    // Without a connection it fails and says so, instead of waiting for one without end.
    networkMode: 'always',
    refetchOnReconnect: true,
    placeholderData: () => {
      const cached = cachedPlaces(user.id);
      return cached && { places: cached, revisions: {} };
    },
  });
  const { data, isPlaceholderData } = places;
  const past = useContext(PastTime) !== null;
  useEffect(() => {
    if (!data || isPlaceholderData || past) return;
    try {
      localStorage.setItem(placesCache(user.id), JSON.stringify(data.places));
    } catch {
      // Without storage the widgets come a moment later.
    }
  }, [data, isPlaceholderData, past, user.id]);
  const change = useMutation({
    meta: { invalidates: false },
    networkMode: 'always',
    // One after the other, so a slow answer cannot bring an older arrangement back.
    scope: { id: `widget-place-${place}` },
    mutationFn: async ({ content, base, after }: PlaceChange) => {
      if (after?.refused) throw changedElsewhere();
      const { revision } = (await requestJson(`/api/widgets/places/${place}`, {
        method: 'PUT',
        body: content,
        ifMatch: after?.revision ?? base,
        timeout: 20_000,
        refused: async (response) => (response.status === 412 ? changedElsewhere() : refusal(response)),
      })) as { revision: string };
      return revision;
    },
    onMutate: async ({ content }) => {
      await client.cancelQueries({ queryKey: placesKey });
      client.setQueryData<LoadedPlaces>(placesKey, (before) => ({
        places: { ...before?.places, [place]: content },
        revisions: { ...before?.revisions },
      }));
    },
    onSuccess: (revision, sent) => {
      sent.revision = revision;
      // Behind this one, a newer change is already on the screen.
      if (underway.get(client)?.[place] !== sent) return;
      client.setQueryData<LoadedPlaces>(placesKey, (before) => ({
        places: { ...before?.places, [place]: sent.content },
        revisions: { ...before?.revisions, [place]: revision },
      }));
    },
    // What could not be sent stays on the screen, so that it can be saved again.
    onError: (error, sent) => {
      if ((error as { status?: number }).status !== 412) return;
      sent.refused = true;
      return client.invalidateQueries({ queryKey: placesKey });
    },
    onSettled: (_revision, _error, sent) => {
      const waiting = underway.get(client);
      if (waiting?.[place] === sent) delete waiting[place];
      delete sent.after;
    },
  });
  const { mutateAsync } = change;
  const send = useCallback(
    (content: WidgetPlaceContent) => {
      const waiting = underway.get(client) ?? {};
      const after = waiting[place];
      const next: PlaceChange = { content, base: client.getQueryData<LoadedPlaces>(placesKey)?.revisions[place], ...(after && { after }) };
      underway.set(client, { ...waiting, [place]: next });
      return mutateAsync(next);
    },
    [client, mutateAsync, place],
  );
  const save = useCallback((content: WidgetPlaceContent) => void send(content).catch(() => undefined), [send]);
  const { refetch } = places;
  const newest = useCallback(async () => {
    const { data, error } = await refetch();
    if (error || !data) throw error ?? new Error('Orbis did not answer. Try again.');
    return data.places[place] ?? nothing;
  }, [place, refetch]);
  const content = data?.places[place] ?? nothing;
  /** Changing a list that was never read would drop what is in it. */
  const ready = Boolean(data) && !isPlaceholderData;
  return {
    content,
    placed: usePlacedWidgets(drawn ?? content.widgets),
    ready,
    /** Why the list could not be read. */
    problem: ready ? null : places.error,
    save: { mutate: save, isPending: change.isPending, isError: change.isError, error: change.error },
    /** The same for whoever waits for the end of it. */
    send,
    /** What the server holds now. */
    newest,
  };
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

/** The values of one approval. When there is a newer one, its template is loaded before any of its values are shown. */
const ownOptions = ({ manifest: { id }, approval }: ApprovedWidget, every: number, enabled: boolean) => {
  const url = `/api/widgets/own/${encodeURIComponent(id)}/data?approval=${encodeURIComponent(approval)}`;
  const options = sourceOptions(['own', id, approval], url, every, enabled);
  return {
    ...options,
    queryFn: async ({ signal, client }: { signal: AbortSignal; client: QueryClient }) => {
      try {
        return (await read<{ reading: WidgetReading | null }>(url, signal, 60_000)).reading;
      } catch (error) {
        if ((error as { status?: number }).status === 409) void client.invalidateQueries({ queryKey: contentKey(id) });
        throw error;
      }
    },
  };
};

/** The clock moves at the start of a minute and stands still while nobody looks. */
export function useMinute(enabled: boolean) {
  const [now, setNow] = useState(() => Date.now());
  const past = useContext(PastTime);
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
  return past ?? now;
}

type Sources = { data?: WidgetReading | null | undefined; error: Error | null; isPending: boolean };
export type WidgetState = { state: 'loading' | 'ready' | 'stale' | 'failed' | 'unavailable'; reason?: string; at?: number };

/** One answer for a widget that reads several sources: it is as good as its worst source, and shows whatever there is. */
export function combineReadings(sources: readonly Sources[]): WidgetState & Pick<TemplateScope, 'values' | 'lists'> {
  const readings = sources.map(({ data, error }): WidgetReading | null | undefined => {
    if (!error) return data;
    const reason = error.message;
    const usable = data && !isWithdrawn(error) && Object.keys(data.values).length + Object.keys(data.lists).length > 0;
    return usable
      ? { ...data, state: 'stale', reason }
      : {
          state: [401, 403].includes((error as { status?: number }).status ?? 0) ? 'unavailable' : 'failed',
          reason,
          at: null,
          every: 0,
          values: {},
          lists: {},
        };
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

const isRead = (name: WidgetSourceName): name is Exclude<WidgetSourceName, 'viewer'> => name !== 'viewer';
/** What has to be asked for these names. The clock and the account are known in the browser. */
const sourceQueries = (names: readonly string[], content: ApprovedWidget, visible: boolean) => [
  ...sourcesFor(names)
    .filter(isRead)
    .map((name) => sourceOptions([name], `/api/widgets/sources/${name}`, sourceInfo(name).every, visible)),
  ...(content.manifest.source && names.some((name) => name.startsWith(ownPrefix))
    ? [ownOptions(content, content.manifest.source.every, visible)]
    : []),
];
const ownNames = ({ source }: WidgetManifest) => (source ? [ownPrefix] : []);
const useViewer = (names: readonly string[], visible: boolean): Record<string, WidgetValue> => {
  const { user } = useAppContext();
  const wanted = sourcesFor(names).includes('viewer');
  const now = useMinute(wanted && visible);
  return useMemo((): Record<string, WidgetValue> => {
    if (!wanted) return {};
    return { 'clock.time': now, 'clock.date': now, 'user.name': user.username };
  }, [now, user.username, wanted]);
};
export function useWidgetFormat() {
  const { timeFormat } = useDesktopPreferences().preferences.appearance;
  return useMemo(() => createFormat({ hour12: timeFormat === '12h' }), [timeFormat]);
}

/** What <if data="theme"> compares with. */
export function useThemeName() {
  const look = useLook();
  return look?.theme ? look.id : 'orbis';
}

/** The name and the sizes of a widget, and a way to read its values again when they come from the server. */
export function useWidgetAbout(id: string | undefined) {
  const client = useQueryClient();
  const { data } = useQuery({ ...contentOptions(id ?? ''), enabled: id !== undefined });
  const keys = data ? sourceQueries([...data.manifest.data, ...ownNames(data.manifest)], data, true).map(({ queryKey }) => queryKey) : [];
  const refresh = () => {
    for (const queryKey of keys) void client.refetchQueries({ queryKey });
  };
  return { name: data?.manifest.name, sizes: data?.manifest.sizes ?? [], refresh: keys.length ? refresh : undefined };
}

/** Lists whose entries have a name people know. A widget that shows one can be told to show a single entry. */
const choiceLists = ['disks', 'ai-tools'] as const;
const choiceList = ({ data }: WidgetManifest) => choiceLists.find((name) => data.includes(name));
const titlesOf = (rows: TemplateScope['lists'][string] = []) => rows.flatMap(({ title }) => (typeof title === 'string' ? [title] : []));
/** What a widget can be told to show alone. */
export function useWidgetChoices(id: string | undefined): string[] {
  const { data } = useQuery({ ...contentOptions(id ?? ''), enabled: id !== undefined });
  const visible = useWindowVisible();
  const list = data && choiceList(data.manifest);
  const { lists } = useQueries({ queries: data && list ? sourceQueries([list], data, visible) : [], combine: combineReadings });
  return list ? titlesOf(lists[list]) : [];
}

/** Everything the template of a widget may name, kept current while somebody looks. */
export function useWidgetScope(content: ApprovedWidget, size: WidgetSize, only?: string): WidgetState & { scope: TemplateScope } {
  const { manifest, types } = content;
  const visible = useWindowVisible();
  const readings = useQueries({ queries: sourceQueries([...manifest.data, ...ownNames(manifest)], content, visible), combine: combineReadings });
  const viewer = useViewer(manifest.data, visible);
  const theme = useThemeName();
  const timed = Object.values(types.lists).some((fields) => Object.values(fields).some((type) => type === 'time' || type === 'hour'));
  const now = useMinute(timed && visible);
  const { values, lists: all, ...state } = readings;
  const lists = useMemo(() => {
    const list = only === undefined ? undefined : choiceList(manifest);
    const rows = list && all[list]?.filter(({ title }) => title === only);
    // A disk that was taken out leaves the widget with all that are there.
    return list && rows?.length ? { ...all, [list]: rows } : all;
  }, [all, manifest, only]);
  const picks = manifest.source?.picks;
  const scope = useMemo(
    () => ({ types, lists, now, values: { ...viewer, ...values, ...pickedValues(picks, lists, now), 'widget.size': size, theme } }),
    [types, lists, now, picks, size, theme, values, viewer],
  );
  return { ...state, scope };
}

const none: Attention = { level: 'none' };
type Answer = { data?: WidgetReading | null | undefined; error: Error | null; dataUpdatedAt: number };
/** Only what was read just now may raise attention. A server that does not answer is no reason to alarm anybody about old numbers. */
const currentOf = ({ data, error, dataUpdatedAt }: Answer): WidgetReading[] =>
  !error && data?.state === 'ready' && Date.now() - dataUpdatedAt < Math.max(60, data.every * 3) * 1000 ? [data] : [];

const rulesOf = ({ attention = [] }: WidgetManifest) => attention;
const ruleNames = (manifest: WidgetManifest) =>
  rulesOf(manifest).flatMap(({ items, data, text }) => [
    ...(items === undefined ? [] : [items]),
    data,
    ...text.flatMap((piece) => (typeof piece === 'string' ? [] : [piece.value])),
  ]);
const contentsOf = (answers: { data: ApprovedWidget | undefined; error: Error | null }[]) =>
  answers.map(({ data, error }) => (isWithdrawn(error) ? undefined : data));

/** The one place that says which widgets need somebody. It asks only for what their rules look at, and shares it with the widgets on the page. */
function usePlacedWidgets(widgets: readonly WidgetPlacement[]): PlacedWidget[] {
  const visible = useWindowVisible();
  const format = useWidgetFormat();
  const ids = useMemo(() => [...new Set(widgets.map(({ widget }) => widget))], [widgets]);
  const contents = useQueries({ queries: ids.map(contentOptions), combine: contentsOf });
  const { queries, wanted, names } = useMemo(() => {
    const queries = new Map<string, ReturnType<typeof sourceOptions>>();
    const wanted = contents.map((content) =>
      (content ? sourceQueries(ruleNames(content.manifest), content, visible) : []).map((options) => {
        const key = options.queryKey.join('/');
        if (!queries.has(key)) queries.set(key, options);
        return key;
      }),
    );
    return { queries, wanted, names: contents.flatMap((content) => (content ? ruleNames(content.manifest) : [])) };
  }, [contents, visible]);
  const viewer = useViewer(names, visible);
  const levels = useCallback(
    (answers: Answer[]) => {
      const readings = new Map([...queries.keys()].map((key, at) => [key, answers[at]]));
      return contents.map((content, at): Attention => {
        if (!content) return none;
        const current = (wanted[at] ?? []).flatMap((key) => {
          const answer = readings.get(key);
          return answer ? currentOf(answer) : [];
        });
        const values = Object.assign({}, viewer, ...current.map((reading) => reading.values));
        const lists = Object.assign({}, ...current.map((reading) => reading.lists));
        return attentionOf(rulesOf(content.manifest), { types: content.types, values, lists }, format);
      });
    },
    [contents, format, queries, viewer, wanted],
  );
  const attention = useQueries({ queries: [...queries.values()], combine: levels });
  return useMemo(
    () =>
      widgets.map((placed) => {
        const at = ids.indexOf(placed.widget);
        const manifest = contents[at]?.manifest;
        return { ...placed, name: manifest?.name ?? placed.widget, sizes: manifest?.sizes ?? [], attention: attention[at] ?? none };
      }),
    [attention, contents, ids, widgets],
  );
}
