import { useLayoutEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import type { LibraryFilters } from './app-library';
import { IconApps, IconSearch, IconX } from '@tabler/icons-react';
import { iconForCategory } from '@/modules/app/helpers/table-helpers';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { openCommandSearch } from './command-search-event';
import './app-library.css';

type FilterKey = 'q' | 'category' | 'sort' | 'server';

export function useLibraryFilters() {
  const [params, setParams] = useSearchParams();
  const latestParams = useRef(params);
  useLayoutEffect(() => {
    latestParams.current = params;
  }, [params]);
  const sort = params.get('sort');
  const filters: LibraryFilters = {
    search: params.get('q') ?? '',
    category: params.get('category') ?? '',
    sort: sort === 'za' || sort === 'opened' || sort === 'installed' ? sort : 'az',
    server: params.get('server') ?? '',
  };
  const change = (key: FilterKey, value: string) => {
    const next = new URLSearchParams(latestParams.current);
    if (value) next.set(key, value);
    else next.delete(key);
    latestParams.current = next;
    setParams(next, { replace: true, preventScrollReset: true });
  };
  return { filters, change };
}

export function AppLibraryControls({
  filters,
  change,
  categories,
  servers = [],
}: {
  filters: LibraryFilters;
  change: (key: FilterKey, value: string) => void;
  categories: string[];
  /** Where the apps run, when there is more than one server. */
  servers?: { id: string; name: string }[];
}) {
  const { t } = useTranslation();
  const categoryLabel = filters.category
    ? filters.category === 'uncategorized'
      ? 'Uncategorized'
      : t(`APP_CATEGORY_${filters.category.toUpperCase()}`, { defaultValue: filters.category.replaceAll('-', ' ') })
    : 'All categories';
  const CategoryIcon = filters.category ? (iconForCategory.find(({ id }) => id === filters.category)?.icon ?? IconApps) : null;
  const sortLabel = { az: 'A–Z', za: 'Z–A', opened: 'Last opened', installed: 'Newest first' }[filters.sort];
  return (
    <fieldset className="app-library-controls" aria-label="App library controls">
      {servers.length > 1 ? (
        <SelectionGroup className="app-library-servers" role="radiogroup" aria-label="Server">
          {[{ id: '', name: 'All servers' }, ...servers].map(({ id, name }) => {
            const chosen = id === filters.server;
            return (
              // biome-ignore lint/a11y/useSemanticElements: The shared selection follows buttons.
              <button key={id} type="button" role="radio" aria-checked={chosen} data-selection-active={chosen} onClick={() => change('server', id)}>
                <span className="orbis-control-label">{name}</span>
              </button>
            );
          })}
        </SelectionGroup>
      ) : null}
      <button
        type="button"
        className="btn app-library-find"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          openCommandSearch('apps');
        }}
        aria-haspopup="dialog"
      >
        <IconSearch size={17} aria-hidden="true" />
        <span className="orbis-control-label">Find an app</span>
      </button>
      <Select value={filters.category || '__all__'} onValueChange={(value) => change('category', value === '__all__' ? '' : value)}>
        <SelectTrigger fitContent className="app-library-select app-library-category" aria-label="Category" value={filters.category || '__all__'}>
          <SelectValue>
            <span className="d-flex align-items-center gap-2">
              {CategoryIcon ? <CategoryIcon size={20} aria-hidden="true" /> : null}
              <span className="orbis-control-label">{categoryLabel}</span>
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__all__">All categories</SelectItem>
          {[...new Set([...categories, 'uncategorized', ...(filters.category ? [filters.category] : [])])].sort().map((category) => {
            const CategoryIcon = iconForCategory.find(({ id }) => id === category)?.icon ?? IconApps;
            const label =
              category === 'uncategorized'
                ? 'Uncategorized'
                : t(`APP_CATEGORY_${category.toUpperCase()}`, { defaultValue: category.replaceAll('-', ' ') });
            return (
              <SelectItem key={category} value={category} textValue={label}>
                <span className="d-flex align-items-center gap-2">
                  <CategoryIcon size={20} aria-hidden="true" />
                  <span className="orbis-control-label">{label}</span>
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      <Select value={filters.sort} onValueChange={(value) => change('sort', value)}>
        <SelectTrigger fitContent className="app-library-select" aria-label="Sort by" value={filters.sort}>
          <SelectValue>
            <span className="orbis-control-label">{sortLabel}</span>
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="az">A–Z</SelectItem>
          <SelectItem value="za">Z–A</SelectItem>
          <SelectItem value="opened">Last opened</SelectItem>
          <SelectItem value="installed">Newest first</SelectItem>
        </SelectContent>
      </Select>
      {filters.search ? (
        <button type="button" className="btn app-library-clear" aria-label="Clear search filter" onClick={() => change('q', '')}>
          <span>{filters.search}</span>
          <IconX size={16} aria-hidden="true" />
        </button>
      ) : null}
    </fieldset>
  );
}
