import { createSearchMatcher } from '@runtipi/common/search';
import { limits, lists } from '@runtipi/common/schemas/theme/registry';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { own } from '@/modules/widgets/template-view';
import { pageCategories, pageDetails, pageIds } from '../workspace/page-registry';

export const places: WidgetRow[] = pageIds.flatMap((page) => {
  const title = pageDetails(page)?.label;
  if (!title) return [];
  const categories = (pageCategories[page]?.list ?? []).map(({ id, label }) => ({
    id: `page:${page}.${id}`,
    title: label,
    icon: `${page}.${id}`,
    detail: title,
  }));
  return [{ id: `page:${page}`, title, icon: `page.${page}` }, ...categories];
});

export type ShellSearch = { text: string; type: (text: string) => void; rows: WidgetRow[] };
/** Apps, pages and their categories, the ones whose name fits first. */
export function useSearchRows(): ShellSearch {
  const [text, type] = useState('');
  const wanted = text.trim();
  const installed = useQuery({ ...getInstalledAppsOptions(), enabled: Boolean(wanted), staleTime: 15_000 }).data?.installed;
  const rows = useMemo(() => {
    if (!wanted) return [];
    const match = createSearchMatcher(wanted);
    const apps = (installed ?? [])
      .filter(({ info }) => info.available)
      .map(({ info }): WidgetRow => ({ id: `app:${info.urn}`, title: info.name, icon: info.urn, detail: 'App' }));
    const starts = ({ title }: WidgetRow) => (String(title).toLocaleLowerCase().startsWith(wanted.toLocaleLowerCase()) ? 0 : 1);
    return [...apps, ...places]
      .filter(({ title, detail }) => match(`${title} ${detail ?? ''}`))
      .sort((left, right) => starts(left) - starts(right))
      .slice(0, Math.min(lists.results.limit, limits.listEntries));
  }, [wanted, installed]);
  return { text, type, rows };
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
