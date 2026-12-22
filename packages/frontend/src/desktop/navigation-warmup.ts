import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStoreState } from '@/stores/app-store';
import { preloadAppLogos } from '@/components/app-logo/app-logo';
import { observeNavigationPreload } from './navigation-preload';
import { prepareNavigationData } from './navigation-data';

export function useNavigationPreload(enabled: boolean) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setReady(false);
      return;
    }
    return observeNavigationPreload(setReady);
  }, [enabled]);
  return enabled && ready;
}

export function useNavigationWarmup(eager = false) {
  const client = useQueryClient();
  const requested = useRef(new Set<string>());
  const warmNavigation = useCallback(
    (path: string) => {
      const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
      if (connection?.saveData || ['slow-2g', '2g'].includes(connection?.effectiveType ?? '') || document.visibilityState !== 'visible') return;
      if (!['/apps', '/app-store'].includes(path) || requested.current.has(path)) return;
      requested.current.add(path);
      const warm = async () => {
        const { search, category } = useAppStoreState.getState();
        const urns = await prepareNavigationData(client, path, { search, category });
        const current = useAppStoreState.getState();
        if (document.visibilityState !== 'visible') return;
        if (path === '/app-store' && (current.search !== search || current.category !== category || current.storeId)) return;
        preloadAppLogos(urns, path === '/apps' ? 'auto' : 'low');
      };
      void warm().catch(() => requested.current.delete(path));
    },
    [client],
  );
  useEffect(() => {
    if (!eager) return;
    warmNavigation('/apps');
    warmNavigation('/app-store');
  }, [eager, warmNavigation]);
  return warmNavigation;
}
