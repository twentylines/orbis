import { preloadMarkdown } from '@/components/markdown/late-markdown';
import { useIdlePreload } from '@/lib/idle-preload';
import { useAppContext } from '@/context/app-context';
import { useTasks } from '@/desktop/tasks';
import {
  getAppOptions,
  getEnabledAppStoresOptions,
  getInstalledAppsOptions,
  searchAppsInfiniteOptions,
} from '@/api-client/@tanstack/react-query.gen';
import { RefreshAppStoresButton } from '@/components/refresh-app-stores/refresh-app-stores';
import { Input } from '@/components/ui/Input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { useCluster } from '@/desktop/cluster';
import { ClusterStore } from '@/desktop/cluster-view';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { DelayedRouteLoading } from '@/desktop/route-loading';
import { useInfiniteScroll } from '@/lib/hooks/use-infinite-scroll';
import { iconForCategory } from '@/modules/app/helpers/table-helpers';
import { createAppStoreState, useAppStoreState } from '@/stores/app-store';
import type { AppCategory, AppInfo, AppInfoSimple } from '@/types/app.types';
import { IconPackage, IconPalette, IconSearch, IconX } from '@tabler/icons-react';
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useEffect, useRef, useState, type ReactNode } from 'react';
import { useWindowVisible } from '@/desktop/window-visibility';
import { storeView } from '../components/store-discover/store-curation';
import { useTranslation } from 'react-i18next';
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { useStore } from 'zustand';
import { StoreViewTransition } from '../components/store-discover/store-view-transition';
import { StoreCatalogue, StoreCatalogueSkeleton } from './store-catalogue';
import { nextStorePreviewHistory, previewedTheme, type StorePreviewHistory } from './store-preview-navigation';
import { useStorePreview } from './store-preview-context';
import { useDockSections } from '@/desktop/dock-sections';
import type { PageModule } from '@/desktop/page-modules';
import { ShownModules, useShownModules } from '@/desktop/shown-modules';
import { storeCategory, storeSection, storeSections, type StoreSection } from './store-sections';
import './app-store-page.css';
import { ThemeStore } from '@/modules/themes/library/theme-store';
import { LateInstallDialog } from '../components/dialogs/install-dialog/late-install-dialog';
import toast from 'react-hot-toast';
import { catalogueInstallAllowed } from '../helpers/catalogue-compatibility';

export const AppStorePageSuspense = () => <DelayedRouteLoading label="Loading app catalogue…" />;

export default function AppStorePage() {
  const cluster = useCluster();
  if (cluster.merged || (cluster.selectedServer && !cluster.selectedServer.local)) return <ClusterStore />;
  return <StoreModules />;
}

function StoreModules() {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const current = storeSection(location.search);
  const shown = useShownModules('store', current);
  if (!shown) return <LocalStore />;
  return (
    <ShownModules
      page="store"
      shown={shown}
      modules={storeSections.map(({ id, label }): PageModule<StoreSection> => {
        const category = storeCategory(id);
        return {
          id,
          label: category ? t(`APP_CATEGORY_${category.toUpperCase()}`) : label,
          Icon: iconForCategory.find((item) => item.id === id)?.icon ?? (id === 'themes' ? IconPalette : IconPackage),
          available: true,
          headed: true,
          render: () => <LocalStore key={id} module={id} />,
        };
      })}
      current={current}
      open={(id) => void navigate(`/app-store?${storeCategory(id) ? 'category' : 'view'}=${id}`)}
      back={{ label: 'All of the Store', run: () => void navigate('/app-store') }}
    />
  );
}

const OneView = ({ active, apps, themes }: { active: 'apps' | 'themes'; apps: ReactNode; themes: ReactNode }) =>
  active === 'themes' ? themes : apps;

/** With a module it is one part of the Store with a search of its own, as a theme may show several at once. */
function LocalStore({ module }: { module?: StoreSection }) {
  useIdlePreload(preloadMarkdown);
  const ownCategory = storeCategory(module);
  const params = useParams<{ storeId: string; appId: string }>();
  const preview = useStorePreview();
  const splitPreview = Boolean(preview?.split && preview.selectedUrn);
  const suggestion = preview?.suggestion;
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedStore = searchParams.get('store') ?? undefined;
  const [state] = useState(() => (module ? createAppStoreState(ownCategory) : useAppStoreState));
  const { setCategory, category, storeId, setStoreId, search: querySearch, setSearch } = useStore(state);
  const [search, setLocalSearch] = useState(querySearch);
  const [themeSearch, setThemeSearch] = useState('');
  const view = module ? storeView(module) : storeView(searchParams.get('view'));
  const browsing = view === 'apps';
  const themes = view === 'themes';
  const visible = useWindowVisible();
  const { user } = useAppContext();
  const installed = useQuery({ ...getInstalledAppsOptions(), enabled: visible && browsing && user.operator, staleTime: 5000 });
  const tasks = useTasks();
  const { installedApps, pendingApps } = useMemo(() => {
    const installedApps = new Set<string>();
    const pendingApps = new Set<string>();
    for (const { app, info } of installed.data?.installed ?? []) {
      if (app.status === 'installing') pendingApps.add(info.urn);
      else if (app.status !== 'missing') installedApps.add(info.urn);
    }
    for (const task of tasks.data?.tasks ?? []) {
      if (['queued', 'running', 'unconfirmed'].includes(task.status)) pendingApps.add(task.appUrn);
    }
    return { installedApps, pendingApps };
  }, [installed.data, tasks.data]);
  const queryClient = useQueryClient();
  const [install, setInstall] = useState<{
    request: number;
    app: AppInfoSimple;
    info?: AppInfo;
    previewInfo?: AppInfo;
    open: boolean;
    missing?: boolean;
    repository?: string;
  } | null>(null);
  const installAnchor = useRef<HTMLButtonElement>(null);
  const openingInstall = install?.open && !install.info;
  const installGeneration = useRef(0);
  const installScope = `${location.pathname}${location.search}`;
  const scopeNow = useRef(installScope);
  const previousScope = useRef(installScope);
  scopeNow.current = installScope;
  const closeInstall = useCallback(() => {
    installGeneration.current++;
    setInstall((value) => (value ? { ...value, open: false } : null));
  }, []);
  useEffect(() => {
    if (previousScope.current === installScope) return;
    previousScope.current = installScope;
    closeInstall();
  }, [installScope, closeInstall]);
  useEffect(
    () => () => {
      installGeneration.current++;
    },
    [],
  );
  const { refetch: refreshTasks } = tasks;
  const prepareInstall = useCallback(
    (app: AppInfoSimple) => {
      if (user.operator && visible) void queryClient.prefetchQuery({ ...getAppOptions({ path: { urn: app.urn } }), staleTime: 15000, retry: false });
    },
    [queryClient, user.operator, visible],
  );
  const openInstall = useCallback(
    async (app: AppInfoSimple, trigger: HTMLButtonElement) => {
      if (!user.operator || !visible || openingInstall) return;
      const scope = installScope;
      const generation = ++installGeneration.current;
      installAnchor.current = trigger;
      const options = getAppOptions({ path: { urn: app.urn } });
      const cached = queryClient.getQueryData(options.queryKey);
      setInstall({ request: generation, app, open: true, previewInfo: cached?.info });
      try {
        const [details, freshTasks] = await Promise.all([queryClient.fetchQuery({ ...options, staleTime: 0 }), refreshTasks()]);
        if (generation !== installGeneration.current || scopeNow.current !== scope) return;
        if (freshTasks.isError || !freshTasks.data) throw new Error('Task status unavailable');
        if (freshTasks.data.tasks.some((task) => task.appUrn === app.urn && ['queued', 'running', 'unconfirmed'].includes(task.status))) {
          toast.error('An operation is already in progress for this app.');
          return;
        }
        if (details.app && details.app.status !== 'missing') {
          toast.error(details.app.status === 'installing' ? 'Installation is already in progress.' : 'This app is already installed.');
          void queryClient.invalidateQueries({ queryKey: getInstalledAppsOptions().queryKey });
          return;
        }
        if (!catalogueInstallAllowed(details.info)) {
          toast.error('This app is unavailable for installation.');
          return;
        }
        const { repository } = details.metadata;
        setInstall({ request: generation, app, info: details.info, open: true, missing: details.app?.status === 'missing', repository });
      } catch {
        if (generation === installGeneration.current && scopeNow.current === scope)
          toast.error('Installation options could not be loaded. Try again.');
      } finally {
        if (generation === installGeneration.current && scopeNow.current === scope) {
          setInstall((value) => (value && !value.info ? { ...value, open: false } : value));
        }
      }
    },
    [user.operator, visible, openingInstall, installScope, queryClient, refreshTasks],
  );
  const visibleSearch = themes ? themeSearch : search;
  const reduced = useReducedMotion();
  const { t } = useTranslation();
  const catalogue = searchAppsInfiniteOptions({ query: { search: querySearch, category, pageSize: 24, storeId: selectedStore } });
  // The next line holds this page back until it knows the repositories. The apps are asked for at the same time, not after it.
  if (browsing && !queryClient.getQueryState(catalogue.queryKey)) void queryClient.prefetchInfiniteQuery(catalogue);
  const { data: appStores } = useSuspenseQuery({ ...getEnabledAppStoresOptions(), staleTime: 60000 });

  useEffect(() => {
    if (selectedStore !== storeId) setStoreId(selectedStore);
  }, [selectedStore, setStoreId, storeId]);

  const changeQuery = useCallback(
    (update: (next: URLSearchParams) => void) => {
      const next = new URLSearchParams(searchParams);
      next.delete('theme');
      update(next);
      setSearchParams(next, {
        preventScrollReset: true,
        state: params.appId ? nextStorePreviewHistory(location.state as StorePreviewHistory | null, location.search, true, suggestion) : undefined,
      });
    },
    [searchParams, setSearchParams, params.appId, location.state, location.search, suggestion],
  );
  const clearSearch = () => {
    setLocalSearch('');
    setSearch('');
  };
  const browse = (nextCategory?: AppCategory) => {
    setCategory(nextCategory);
    changeQuery((next) => next.set('view', 'apps'));
  };
  useDockSections(
    params.appId || module || previewedTheme(location.search)
      ? null
      : {
          path: '/app-store',
          label: 'Store',
          items: [
            { id: 'apps', label: 'Apps' },
            { id: 'themes', label: 'Themes' },
          ],
          current: view,
          choose: (id) => changeQuery((next) => next.set('view', id)),
        },
  );
  const hasFilters = Boolean(search || (category && !ownCategory) || selectedStore);
  const clearFilters = () => {
    clearSearch();
    setCategory(ownCategory);
    changeQuery((next) => {
      next.delete('store');
      if (!ownCategory) next.set('view', 'apps');
    });
  };
  const { data, hasNextPage, isFetchingNextPage, isFetching, isError, isFetchNextPageError, isPlaceholderData, refetch, fetchNextPage } =
    useInfiniteQuery({
      ...catalogue,
      staleTime: 60000,
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      placeholderData: keepPreviousData,
      enabled: browsing,
    });
  const lastResults = useRef(data);
  useEffect(() => {
    if (data && !isPlaceholderData) lastResults.current = data;
  }, [data, isPlaceholderData]);
  const showingPreviousResults = !data && Boolean(lastResults.current?.pages.some((page) => page.data.length));
  const displayedResults = data ?? (showingPreviousResults ? lastResults.current : undefined);
  const apps = useMemo(() => displayedResults?.pages.flatMap((page) => page.data) ?? [], [displayedResults]);
  const total = data?.pages[0]?.total ?? 0;
  const updating = isPlaceholderData || search !== querySearch || (isFetching && !isFetchingNextPage);
  const moreAllowed = useRef(false);
  const requestMore = useRef(fetchNextPage);
  moreAllowed.current = visible && browsing && Boolean(hasNextPage) && !isError && !updating && !isFetching;
  requestMore.current = fetchNextPage;
  const loadMore = useCallback(() => {
    if (!moreAllowed.current) return;
    moreAllowed.current = false;
    void requestMore.current({ cancelRefetch: false });
  }, []);
  const { lastElementRef } = useInfiniteScroll({
    fetchNextPage: loadMore,
    hasNextPage: Boolean(hasNextPage) && !isError && !updating,
    isFetching: isFetching || !visible || !browsing,
    scope: JSON.stringify([querySearch, category, selectedStore]),
  });

  if (params.storeId && !params.appId) return <Navigate to={`/app-store?store=${encodeURIComponent(params.storeId)}`} />;
  const Views = module ? OneView : StoreViewTransition;
  return (
    <section
      className="orbis-store"
      data-store-facet={view}
      data-split-preview={splitPreview || undefined}
      data-reduced-motion={reduced ? 'true' : undefined}
      aria-label="Store catalogue"
    >
      <div part="page.actions" className="orbis-store-toolbar" data-alone={module ? 'true' : undefined}>
        <div className="orbis-store-search">
          <IconSearch size={20} aria-hidden="true" />
          <Input
            value={visibleSearch}
            onChange={(event) => {
              if (themes) {
                setThemeSearch(event.target.value);
                return;
              }
              setLocalSearch(event.target.value);
              setSearch(event.target.value);
            }}
            aria-label={themes ? 'Search theme packs' : t('APP_STORE_SEARCH_PLACEHOLDER')}
            placeholder="Search"
          />
          {visibleSearch ? (
            <button
              part="button"
              type="button"
              className="orbis-store-clear-search"
              onClick={themes ? () => setThemeSearch('') : clearSearch}
              aria-label={themes ? 'Clear theme search' : 'Clear app search'}
            >
              <IconX part="button.icon" size={18} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        {module ? null : (
          <SelectionGroup className="orbis-store-view-choice" role="group" aria-label="Store view">
            <button part="button" type="button" data-store-view="apps" aria-label="Apps" aria-pressed={!themes} onClick={() => browse(category)}>
              <span part="button.label" className="orbis-control-label">
                Apps
              </span>
            </button>
            <button
              part="button"
              type="button"
              data-store-view="themes"
              aria-label="Themes"
              aria-pressed={themes}
              onClick={() => changeQuery((next) => next.set('view', 'themes'))}
            >
              <span part="button.label" className="orbis-control-label">
                Themes
              </span>
            </button>
          </SelectionGroup>
        )}
        <div
          className="orbis-store-filters"
          data-inactive={themes ? 'true' : undefined}
          aria-hidden={themes || undefined}
          inert={themes || undefined}
        >
          {ownCategory ? null : (
            <div className="orbis-store-category">
              <Select value={category ?? 'all'} onValueChange={(value) => browse(value === 'all' ? undefined : (value as AppCategory))}>
                <SelectTrigger aria-label="App category">
                  {category ? null : (
                    <span className="orbis-store-compact-filter-name" aria-hidden="true">
                      Category
                    </span>
                  )}
                  <SelectValue className={category ? 'orbis-store-category-value' : 'orbis-store-category-value orbis-store-filter-default'} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">
                    <span className="orbis-store-category-text">All categories</span>
                  </SelectItem>
                  {iconForCategory.map((item) => {
                    const CategoryIcon = item.icon;
                    return (
                      <SelectItem key={item.id} value={item.id}>
                        <span className="orbis-store-category-option">
                          <CategoryIcon size={18} aria-hidden="true" />
                          <span className="orbis-store-category-text">{t(`APP_CATEGORY_${item.id.toUpperCase()}`)}</span>
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>
          )}
          {appStores.appStores.length > 1 || selectedStore ? (
            <div className="orbis-store-source">
              <Select
                value={selectedStore ?? ''}
                onValueChange={(value) =>
                  changeQuery((next) => {
                    if (value) next.set('store', value);
                    else next.delete('store');
                  })
                }
              >
                <SelectTrigger aria-label="App repository">
                  {selectedStore ? null : (
                    <span className="orbis-store-compact-filter-name" aria-hidden="true">
                      Source
                    </span>
                  )}
                  <span className={selectedStore ? undefined : 'orbis-store-filter-default'}>
                    <SelectValue />
                  </span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">All repositories</SelectItem>
                  {appStores.appStores.map((store) => (
                    <SelectItem key={store.slug} value={store.slug}>
                      {store.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
        </div>
        <div
          className="orbis-store-refresh"
          data-inactive={themes ? 'true' : undefined}
          aria-hidden={themes || undefined}
          inert={themes || undefined}
        >
          <RefreshAppStoresButton />
        </div>
      </div>
      <Views
        active={view}
        themes={<ThemeStore search={themeSearch} />}
        apps={
          <div className="orbis-store-catalogue">
            <div part="section" className="orbis-store-results" aria-busy={updating || undefined}>
              <div className="orbis-store-result-heading">
                <div>
                  <h2 part="section.title">{category ? t(`APP_CATEGORY_${category.toUpperCase()}`) : search ? 'Search results' : 'All apps'}</h2>
                  <p aria-live="polite">
                    {updating
                      ? 'Updating results…'
                      : data
                        ? `${total.toLocaleString()} ${total === 1 ? 'app' : 'apps'}`
                        : isError
                          ? 'Results unavailable'
                          : 'Loading apps…'}
                  </p>
                </div>
                {hasFilters ? (
                  <button part="button" type="button" onClick={clearFilters}>
                    <span part="button.label" className="orbis-control-label">
                      Clear filters
                    </span>{' '}
                    <IconX part="button.icon" size={16} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              {isError ? (
                <div part="notice" data-level="error" className="orbis-store-message" role="alert">
                  <p part="notice.text">
                    {isFetchNextPageError
                      ? 'More apps could not be loaded.'
                      : data
                        ? 'The catalogue could not be refreshed. The last loaded results are shown.'
                        : showingPreviousResults
                          ? 'These results could not be loaded. The previous results are shown.'
                          : 'The app catalogue could not be loaded.'}
                  </p>
                  <button part="button" type="button" onClick={() => void (isFetchNextPageError ? fetchNextPage() : refetch())}>
                    Try again
                  </button>
                </div>
              ) : null}
              {!data && !isError ? (
                <StoreCatalogueSkeleton />
              ) : apps.length ? (
                <>
                  <StoreCatalogue
                    apps={apps}
                    inactive={showingPreviousResults || isPlaceholderData}
                    lastElementRef={lastElementRef}
                    canInstall={user.operator && installed.isSuccess && tasks.isSuccess && !tasks.isError}
                    installedApps={installedApps}
                    pendingApps={pendingApps}
                    onInstall={openInstall}
                    onPrepareInstall={prepareInstall}
                  />
                  {hasNextPage ? (
                    <div className="orbis-store-pagination">
                      <span>
                        {apps.length.toLocaleString()} of {total.toLocaleString()} apps loaded.
                      </span>
                      <button part="button" type="button" disabled={isFetching || updating} onClick={loadMore}>
                        {isFetchingNextPage ? 'Loading more apps…' : 'Load more apps'}
                      </button>
                    </div>
                  ) : null}
                </>
              ) : data && !isError ? (
                <div part="empty" className="orbis-store-message">
                  <p>{hasFilters ? t('APP_STORE_NO_RESULTS_SUBTITLE') : 'No apps are available from the enabled repositories.'}</p>
                  {hasFilters ? (
                    <button part="button" type="button" onClick={clearFilters}>
                      Show all apps
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        }
      />
      {install ? (
        <LateInstallDialog
          key={install.request}
          preview={install.app}
          anchor={installAnchor}
          info={install.info ?? install.previewInfo}
          checking={!install.info}
          isOpen={install.open}
          onClose={closeInstall}
          requireNew={!install.missing}
          repository={install.repository}
        />
      ) : null}
    </section>
  );
}
