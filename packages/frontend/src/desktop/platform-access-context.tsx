import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useMemo, type PropsWithChildren } from 'react';
import { useUserContext } from '@/context/user-context';
import {
  appsOnDashboard,
  hasNativeTailscale,
  isTailscaleAddress,
  pairedPlatformAccessKey,
  parsePlatformAccess,
  parsePrivateAppRoutes,
  readPlatformAccess,
  endpointsOnDashboard,
  type PrivateAppAccessList,
  type PlatformAccessStatus,
  type PrivateTransportEndpoints,
} from './platform-access';

type PlatformAccess = {
  status?: PlatformAccessStatus;
  detected: boolean;
  restricted: boolean;
  apps?: PrivateAppAccessList;
  tcpEndpoints?: PrivateTransportEndpoints<'tcp'>;
  udpEndpoints?: PrivateTransportEndpoints<'udp'>;
  checking: boolean;
  appsPending: boolean;
  appsFailed: boolean;
  sessionSignal?: AbortSignal;
  refresh: () => void;
};

const queryBehavior = {
  staleTime: 30_000,
  gcTime: 0,
  refetchOnWindowFocus: true,
  retry: false,
} as const;

const PlatformAccessContext = createContext<PlatformAccess | null>(null);

export function PlatformAccessProvider({ children }: PropsWithChildren) {
  const { isLoggedIn, sessionAbortSignal } = useUserContext();
  const queryClient = useQueryClient();
  const hostname = globalThis.location?.hostname ?? '';
  const enabled = Boolean(hostname) && isLoggedIn && !sessionAbortSignal.aborted;
  const observedTailscale = isTailscaleAddress(hostname);
  const status = useQuery({
    queryKey: ['orbis-platform-access'],
    queryFn: ({ signal }) => readPlatformAccess('', parsePlatformAccess, [signal, sessionAbortSignal]),
    enabled,
    refetchInterval: ({ state }) => (observedTailscale || hasNativeTailscale(state.data) ? 30_000 : false),
    ...queryBehavior,
  });
  const current = isLoggedIn ? status.data : undefined;
  const restricted = observedTailscale || current?.mode === 'tailscale';
  const appBase = current?.appPortsOnly && current.nativeNode?.hostname ? `https://${current.nativeNode.hostname}/` : current?.dashboardUrl;
  const appOrigin = enabled && current?.mode === 'tailscale' && !status.isError ? appBase : null;
  const apps = useQuery({
    queryKey: ['orbis-platform-access', 'apps', appOrigin, current?.appPortsOnly],
    queryFn: ({ signal }) => readPlatformAccess('/apps', parsePrivateAppRoutes, [signal, sessionAbortSignal]),
    enabled: Boolean(appOrigin),
    refetchInterval: 30_000,
    ...queryBehavior,
  });
  const routes = useMemo(() => {
    if (!appOrigin || apps.isError || !apps.data) return undefined;
    return {
      apps: appsOnDashboard(apps.data.apps, appOrigin),
      tcpEndpoints: endpointsOnDashboard(apps.data.tcpEndpoints, appOrigin),
      udpEndpoints: endpointsOnDashboard(apps.data.udpEndpoints, appOrigin),
    };
  }, [apps.data, apps.isError, appOrigin]);
  return (
    <PlatformAccessContext.Provider
      value={{
        status: status.isError && current ? { ...current, state: 'unavailable', dashboard: 'unavailable', dashboardUrl: null } : current,
        detected: enabled && (observedTailscale || hasNativeTailscale(current)),
        restricted,
        ...routes,
        checking: status.isFetching || (restricted && apps.isFetching),
        appsPending: restricted && (status.isPending || (Boolean(appOrigin) && apps.isPending)),
        appsFailed: status.isError || apps.isError || (restricted && !status.isPending && !appOrigin),
        sessionSignal: enabled ? sessionAbortSignal : undefined,
        refresh: () => {
          void status.refetch();
          if (appOrigin) void apps.refetch();
          if (restricted) void queryClient.invalidateQueries({ queryKey: [pairedPlatformAccessKey] });
        },
      }}
    >
      {children}
    </PlatformAccessContext.Provider>
  );
}

const inactiveAccess: PlatformAccess = {
  detected: false,
  restricted: false,
  checking: false,
  appsPending: false,
  appsFailed: false,
  refresh: () => undefined,
};

export const usePlatformAccess = () => useContext(PlatformAccessContext) ?? inactiveAccess;
