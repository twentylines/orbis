import { checkAppEntrance, checkBrowserConnection, enterLocalWindow } from './app-frame-check';
import { usePlatformAccess } from './platform-access-context';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from 'react';
import { queryOptions, useQueries, useQuery } from '@tanstack/react-query';
import type { AppLaunchRequest } from './app-window-state';
import { appEmbeddingBoundary, type AppEmbeddingCheck } from './app-opening';

type BlockedApps = Record<string, { url: string; reason: string }>;
const EmbeddingContext = createContext<{ blocked: BlockedApps; report: (urn: string, url: string) => void }>({
  blocked: {},
  report: () => undefined,
});

export function AppEmbeddingProvider({ children }: PropsWithChildren) {
  const [blocked, setBlocked] = useState<BlockedApps>({});
  const report = useCallback((urn: string, url: string) => {
    setBlocked((previous) => {
      const current = previous[urn];
      const boundary = appEmbeddingBoundary(url, window.location.origin);
      if (boundary) {
        if (current?.url === url && current.reason === boundary.reason) return previous;
        return { ...previous, [urn]: { url, reason: boundary.reason } };
      }
      if (!current || current.url !== url) return previous;
      const next = { ...previous };
      delete next[urn];
      return next;
    });
  }, []);
  const value = useMemo(() => ({ blocked, report }), [blocked, report]);
  return <EmbeddingContext.Provider value={value}>{children}</EmbeddingContext.Provider>;
}

export const useBlockedAppEmbeds = () => useContext(EmbeddingContext).blocked;

function embeddingOptions(urn: string, url: string, enabled: boolean, refresh?: () => boolean, privateAddress = false) {
  const origin = window.location.origin;
  return queryOptions({
    queryKey: ['app-embedding', urn, url, origin, privateAddress],
    enabled,
    staleTime: 30_000,
    networkMode: 'always',
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }): Promise<AppEmbeddingCheck> => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
      if (!url) return { status: 'blocked', reason: 'invalid-address' };
      const mixed = new URL(url).protocol === 'http:' && window.location.protocol === 'https:';
      if (privateAddress || urn.includes('/')) return mixed ? { status: 'blocked', reason: 'mixed-content' } : checkBrowserConnection(url, deadline);
      const params = new URLSearchParams({ destination: url, parentOrigin: origin });
      if (refresh?.()) params.set('refresh', 'true');
      try {
        const docker = /^docker:([a-f0-9]{64}):\d+$/.exec(urn);
        const route = docker ? `docker-apps/${docker[1]}` : `apps/${encodeURIComponent(urn)}`;
        const response = await dashboardFetch(`/api/${route}/embedding-compatibility?${params}`, { signal: deadline });
        if (!response.ok) return { status: 'unknown', reason: 'check-unavailable' };
        const value: unknown = await response.json();
        if (value && typeof value === 'object' && 'status' in value && 'reason' in value && 'targetUrl' in value) {
          const { status, reason, targetUrl } = value;
          if (
            targetUrl === new URL(url).href &&
            ['blocked', 'not-blocked-by-headers', 'unknown'].includes(String(status)) &&
            typeof reason === 'string'
          ) {
            if (status === 'blocked' && new URL(url).protocol === 'https:' && window.location.protocol === 'http:')
              return { status: 'blocked', reason: 'https-window' };
            if (reason === 'check-window') return checkAppEntrance(url, 'probePath' in value ? value.probePath : null, deadline);
            if (reason === 'unverified-destination') return { status: 'blocked', reason: 'external-address' };
            if (
              status === 'blocked' &&
              ['local-certificate', 'mixed-content', 'x-frame-options-deny', 'x-frame-options-sameorigin', 'csp-frame-ancestors'].includes(reason)
            ) {
              const query = new URLSearchParams({ urn, destination: url });
              const grant = await dashboardFetch(`/api/app-windows?${query}`, { method: 'POST', signal: deadline });
              if (grant.ok) return enterLocalWindow(origin, await grant.json(), deadline);
              if (grant.status === 403) return { status: 'blocked', reason: 'local-operator' };
              if (grant.status === 503) return { status: 'unknown', reason: 'host-unavailable' };
            }
            if (status === 'not-blocked-by-headers' || reason === 'head-unsupported') {
              const browser = await checkBrowserConnection(url, deadline);
              if (browser.reason === 'window-unavailable') return browser;
            }
            return { status: status as AppEmbeddingCheck['status'], reason };
          }
        }
      } catch {
        if (signal.aborted) throw new Error('Window compatibility check canceled.');
      }
      return { status: 'unknown', reason: 'check-unavailable' };
    },
  });
}

export function useAppEmbeddingAlternatives(urn: string, alternatives: readonly { url: string }[], enabled: boolean) {
  return useQueries({ queries: enabled ? alternatives.map(({ url }) => embeddingOptions(urn, url, true)) : [] });
}

export function useAppEmbedding(request: AppLaunchRequest, enabled: boolean) {
  const { report } = useContext(EmbeddingContext);
  const url = request.launchUrl ?? '';
  const refreshNext = useRef(false);
  const access = usePlatformAccess();
  const check = useQuery(
    embeddingOptions(
      request.urn,
      url,
      enabled,
      () => {
        const refresh = refreshNext.current;
        refreshNext.current = false;
        return refresh;
      },
      access.restricted,
    ),
  );
  useEffect(() => {
    report(request.urn, url);
  }, [request.urn, url, report]);
  return {
    ...check,
    recheck: () => {
      refreshNext.current = true;
      return check.refetch();
    },
  };
}
