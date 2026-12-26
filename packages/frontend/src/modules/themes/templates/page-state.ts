import type { PageState, Sorting } from '@runtipi/common/schemas/template-view';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { useCallback, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { pageAddress } from '@/modules/widgets/template-actions';
import { useLook } from '../active-look';
import { combine, type Combine } from '../shell/icon-selection';

/** What stays as somebody left it, per look and page of this browser. */
type Kept = { view?: string; hidden?: string[]; folded?: string[] };
const store = 'orbis-theme-pages-v1';
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const words = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : undefined);
const readAll = (): Record<string, unknown> => {
  try {
    const all: unknown = JSON.parse(localStorage.getItem(store) ?? '{}');
    return isRecord(all) ? all : {};
  } catch {
    return {};
  }
};
export function readKept(place: string): Kept {
  const entry = readAll()[place];
  if (!isRecord(entry)) return {};
  const [hidden, folded] = [words(entry.hidden), words(entry.folded)];
  return { ...(typeof entry.view === 'string' && { view: entry.view }), ...(hidden && { hidden }), ...(folded && { folded }) };
}
function keep(place: string, kept: Kept) {
  try {
    localStorage.setItem(store, JSON.stringify({ ...readAll(), [place]: kept }));
  } catch {
    // Without storage it only lasts as long as the page.
  }
}
const toggled = (name: string, list: readonly string[] = []) => (list.includes(name) ? list.filter((entry) => entry !== name) : [...list, name]);

type TabsNode = { id: number; categories: (string[] | undefined)[] };
const tabsIn = (nodes: readonly TemplateNode[]): TabsNode[] =>
  nodes.flatMap((node) => {
    if (node.type !== 'tabs') return 'children' in node ? tabsIn(node.children) : [];
    return [{ id: node.id, categories: node.children.flatMap((tab) => (tab.type === 'tab' ? [tab.categories] : [])) }];
  });

export type PageControls = {
  state: PageState;
  view: string;
  hidden: readonly string[];
  folded: readonly string[];
  setView: (view: string) => void;
  togglePart: (name: string) => void;
  toggleFold: (name: string) => void;
  /** `all` are the entries to choose at once. Only a list that takes several is asked for more than one. */
  choose: (items: string, id: string, how?: Combine, all?: readonly string[]) => void;
  sort: (items: string, by: Sorting) => void;
  find: (items: string, what: { text?: string; category?: string }) => void;
  openTab: (id: number, tab: number) => void;
};

/** Everything somebody can choose on a page that a theme draws. The address decides about tabs that stand for a category. */
export function usePageState(
  name: string,
  nodes: readonly TemplateNode[],
  current: string | null | undefined,
  addressOf: (category: string) => string = pageAddress,
  /** What the address asks the list of the store for. */
  wanted?: string,
): PageControls {
  const place = `${useLook()?.id ?? 'orbis'}/${name}`;
  const { key, pathname, search } = useLocation();
  const navigate = useNavigate();
  const [page = ''] = name.split('.');
  const rows = useMemo(() => tabsIn(nodes), [nodes]);
  const [kept, setKept] = useState(() => readKept(place));
  const [picked, setPicked] = useState<Record<number, { tab: number; at: string }>>({});
  const [chosen, setChosen] = useState<Record<string, readonly string[]>>({});
  const [sorted, setSorted] = useState<Record<string, Sorting>>({});
  const [found, setFound] = useState<Record<string, { text?: string; category?: string }>>({});
  const [asked, setAsked] = useState<string>();
  if (wanted !== asked) {
    setAsked(wanted);
    if (wanted) setFound((before) => ({ ...before, catalogue: { ...before.catalogue, category: wanted } }));
  }
  const change = useCallback(
    (next: (before: Kept) => Kept) =>
      setKept((before) => {
        const after = next(before);
        keep(place, after);
        return after;
      }),
    [place],
  );
  const tabs = useMemo(
    () =>
      Object.fromEntries(
        rows.map(({ id, categories }) => {
          const last = picked[id];
          const addressed = current ? categories.findIndex((names) => names?.includes(`${page}.${current}`)) : -1;
          return [id, last?.at === key || (addressed < 0 && last) ? last.tab : Math.max(0, addressed)];
        }),
      ),
    [rows, picked, current, page, key],
  );
  const state = useMemo(
    () => ({
      tabs,
      chosen: Object.fromEntries(Object.entries(chosen).map(([items, ids]) => [items, ids.at(-1) ?? ''])),
      several: chosen,
      sorted,
      found,
    }),
    [tabs, chosen, sorted, found],
  );
  return {
    state,
    view: kept.view ?? 'default',
    hidden: kept.hidden ?? [],
    folded: kept.folded ?? [],
    setView: (view) => change((before) => ({ ...before, view })),
    togglePart: (part) => change((before) => ({ ...before, hidden: toggled(part, before.hidden) })),
    toggleFold: (part) => change((before) => ({ ...before, folded: toggled(part, before.folded) })),
    choose: (items, id, how = 'only', all = [id]) => setChosen((before) => ({ ...before, [items]: [...combine(new Set(before[items]), all, how)] })),
    sort: (items, by) => setSorted((before) => ({ ...before, [items]: by })),
    find: (items, what) => setFound((before) => ({ ...before, [items]: { ...before[items], ...what } })),
    openTab: (id, tab) => {
      const category = rows.find((row) => row.id === id)?.categories[tab]?.[0];
      setPicked((before) => ({ ...before, [id]: { tab, at: category ? '' : key } }));
      const address = category && addressOf(category);
      if (address && address !== pathname + search) void navigate(address, { replace: true, preventScrollReset: true });
    },
  };
}
