import { createSearchMatcher } from '@runtipi/common/search';
import { limits } from '@runtipi/common/schemas/theme/basics';
import { lists } from '@runtipi/common/schemas/theme/registry';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { useAppContext } from '@/context/app-context';
import { commandSearchEvent, openCommandSearch } from '@/desktop/command-search-event';
import { own } from '@/modules/widgets/template-view';
import { useOpenedApps } from '@/desktop/app-launcher';
import { useDesktopPreferences } from '@/desktop/preferences';
import { usePairedRows } from '../templates/theme-scope';
import { usePlaceRows } from '../workspace/page-names';

export type ShellSearch = { text: string; type: (text: string) => void; rows: WidgetRow[] };
/** Apps, pages and their categories, the ones whose name fits first. The last one asks Orbis. */
export function useSearchRows(): ShellSearch {
  const [text, type] = useState('');
  const wanted = text.trim();
  const { user } = useAppContext();
  const apps = useQuery({ ...getInstalledAppsOptions(), enabled: Boolean(wanted), staleTime: 15_000 });
  const installed = apps.data?.installed;
  const places = usePlaceRows();
  const elsewhere = usePairedRows(Boolean(wanted), useOpenedApps(), useDesktopPreferences().preferences.workspace.pinnedApps);
  const rows = useMemo(() => {
    if (!wanted) return [];
    const match = createSearchMatcher(wanted);
    const programs = (installed ?? [])
      .filter(({ info }) => info.available)
      .map(({ info }): WidgetRow => ({ id: `app:${info.urn}`, title: info.name, icon: info.urn, detail: 'App' }))
      .concat(elsewhere.map((row) => ({ ...row, detail: 'App' })));
    const starts = ({ title }: WidgetRow) => (String(title).toLocaleLowerCase().startsWith(wanted.toLocaleLowerCase()) ? 0 : 1);
    const found = [...programs, ...places]
      .filter(({ title, detail, orbis }) => match(`${title} ${detail ?? ''} ${orbis ?? ''}`))
      .sort((left, right) => starts(left) - starts(right))
      .slice(0, Math.min(lists.results.limit, limits.listEntries) - 1);
    if (!user.operator || (apps.isPending && !found.length)) return found;
    return [...found, { id: `ask:${wanted}`, title: `Ask Orbis: ${wanted}`, icon: 'page.assistant' }];
  }, [wanted, installed, elsewhere, apps.isPending, places, user.operator]);
  return { text, type, rows };
}

/** For a theme whose search is a window. */
export function SearchKeys({ open }: { open: () => void }) {
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    const asked = () => latest.current();
    const pressed = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      openCommandSearch();
    };
    window.addEventListener(commandSearchEvent, asked);
    window.addEventListener('keydown', pressed);
    return () => {
      window.removeEventListener(commandSearchEvent, asked);
      window.removeEventListener('keydown', pressed);
    };
  }, []);
  return null;
}

export function SearchField({
  search,
  classes,
  open,
  label = 'Search apps, pages and settings',
}: {
  search: ShellSearch;
  classes?: string[];
  open: (row: WidgetRow) => void;
  label?: string;
}) {
  return (
    <input
      type="search"
      part="search.field"
      className="shell-field"
      aria-label={label}
      placeholder="Search"
      autoComplete="off"
      value={search.text}
      {...own(classes)}
      onChange={({ target }) => search.type(target.value)}
      onKeyDown={(event) => {
        const [first] = search.rows;
        if (event.key === 'Enter' && first) {
          event.preventDefault();
          open(first);
          search.type('');
        } else if (event.key === 'Escape' && search.text) {
          event.stopPropagation();
          search.type('');
        }
      }}
    />
  );
}
