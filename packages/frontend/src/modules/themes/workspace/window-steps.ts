import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { pageCategories, pagePath, type PageId } from './page-registry';
import type { PageWindow, PageWorkspace } from './page-workspace';

const useWindowState = ({ handle }: Pick<PageWindow, 'handle'>) =>
  useSyncExternalStore(
    useCallback((listener: () => void) => handle.router.subscribe(listener), [handle]),
    () => handle.router.state,
  );

/** Which category the page of a window shows, and whether it is still loading. */
export function useWindowPlace(item: Pick<PageWindow, 'handle' | 'page'>) {
  const state = useWindowState(item);
  const categories = pageCategories[item.page];
  const current = categories?.current(state.location);
  return {
    category: current ? categories?.list.find(({ id }) => id === current) : undefined,
    loading: state.navigation.state !== 'idle' || state.revalidation === 'loading',
  };
}

/** Where a window can go from here. What is not possible right now is undefined. */
export function useWindowSteps({ key, handle, page }: Pick<PageWindow, 'key' | 'handle' | 'page'>, workspace: PageWorkspace) {
  const { location } = useWindowState({ handle });
  return useMemo(() => {
    const above: PageId | null =
      pageCategories[page]?.current(location) || location.pathname !== pagePath(page) ? page : page === 'home' ? null : 'home';
    return {
      'go-back': handle.keyAt(-1) === undefined ? undefined : () => void handle.router.navigate(-1),
      'go-forward': handle.keyAt(1) === undefined ? undefined : () => void handle.router.navigate(1),
      'go-up': above ? () => (above === key ? void handle.router.navigate(pagePath(above)) : workspace.openPage(above)) : undefined,
    };
  }, [key, handle, page, workspace, location]);
}
