import { leaveForGood } from '@/lib/departure';
import { appContext as fetchAppContext, type AppContextDto } from '@/api-client';
import { appContextOptions, appContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { watchDashboardSession } from '@/lib/dashboard-session-transport';
import { openWorkspace, sameAccount } from '@/lib/workspace-account';
import { patchAppContext } from './app-context-cache';

type DesktopContext = Pick<AppContextDto, 'user' | 'userSettings' | 'version'> & { assistantReady?: boolean };

interface AppContextValue extends DesktopContext {
  refreshAppContext: () => Promise<void>;
  setAppContext: (newAppContext: Partial<DesktopContext>) => void;
  sessionIdentity: object;
}

const AppContext = createContext<AppContextValue | null>(null);

export const AppContextProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const queryClient = useQueryClient();
  const sessionIdentity = useRef({}).current;

  // Suspense handles an initial failure; cached context keeps the desktop usable during a server restart.
  const { data: appContext } = useSuspenseQuery({
    ...appContextOptions(),
    staleTime: 2000,
    queryFn: async ({ signal }) => {
      const { data } = await fetchAppContext({ headers: { 'X-Orbis-Context': 'desktop' }, signal, throwOnError: true });
      return data;
    },
  });

  const refreshAppContext = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: appContextQueryKey() });
  }, [queryClient]);

  // Another tab can sign in as someone else. Forms and cached answers here belong to the account they were opened for.
  const account = useRef(appContext.user).current;
  const replaced = !sameAccount(account, appContext.user);
  useLayoutEffect(() => openWorkspace(account), [account]);
  useEffect(() => watchDashboardSession(() => void refreshAppContext()), [refreshAppContext]);
  useEffect(() => {
    if (!replaced) return;
    leaveForGood();
    window.location.replace('/');
  }, [replaced]);

  const setAppContext = useCallback(
    (patch: Partial<DesktopContext>) => {
      patchAppContext(queryClient, patch, appContext);
    },
    [queryClient, appContext],
  );

  const value = useMemo(
    () => ({
      assistantReady: (appContext as DesktopContext).assistantReady === true,
      user: appContext.user,
      userSettings: appContext.userSettings,
      version: appContext.version,
      sessionIdentity,
      refreshAppContext,
      setAppContext,
    }),
    [appContext, sessionIdentity, refreshAppContext, setAppContext],
  );

  if (replaced) return null;
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

export const useAppContext = () => {
  const context = useContext(AppContext);
  if (context === null) {
    throw new Error('useAppContext must be used within an AppContextProvider');
  }
  return context;
};
