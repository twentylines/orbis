import { userContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import type { SessionSeed } from '@/lib/route-session';
import { UserContextProvider } from '@/context/user-context';
import { QueryClientProvider, QueryErrorResetBoundary } from '@tanstack/react-query';
import { createAppQueryClient } from '@/lib/query-client';
import { takeStartupClient } from '@/lib/startup-data';
import { type PropsWithChildren, Suspense, useLayoutEffect, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { ErrorPage } from '../error/error-page';
import { I18nProvider } from './i18n/i18n-provider';
import { ThemeProvider } from './theme/theme-provider';
import { DebugPanel } from '../debug-panel/debug-panel';
import { DesktopPreferencesProvider, useDesktopPreferences, useDesktopDisplay } from '@/desktop/preferences';
import { useStartupReady, useStartupSession } from '@/components/startup/startup-boundary';
import { PlatformAccessProvider } from '@/desktop/platform-access-context';
import { ThemeHost } from '@/modules/themes/theme-host';

export const ProviderLoadingBridge = () => {
  useStartupReady(false);
  return null;
};

const StartupOnboardingBridge = () => {
  const { requiresOnboarding, syncState } = useDesktopPreferences();
  const { setFirstSetup } = useStartupSession();
  useLayoutEffect(() => {
    setFirstSetup(syncState === 'saved' && requiresOnboarding);
    return () => setFirstSetup(false);
  }, [requiresOnboarding, setFirstSetup, syncState]);
  return null;
};

const ThemedProviders = ({ children }: PropsWithChildren) => {
  const { resolvedMode } = useDesktopDisplay();
  return (
    <ThemeProvider colourMode={resolvedMode}>
      <I18nProvider>{children}</I18nProvider>
    </ThemeProvider>
  );
};

export const Providers = ({ children, initialSession }: PropsWithChildren<{ initialSession?: SessionSeed }>) => {
  const [queryClient] = useState(() => {
    const client = takeStartupClient(initialSession) ?? createAppQueryClient();
    if (initialSession && Date.now() - initialSession.at < 2000)
      client.setQueryData(userContextQueryKey(), initialSession.data, { updatedAt: initialSession.at });
    return client;
  });
  return (
    <QueryClientProvider client={queryClient}>
      <QueryErrorResetBoundary>
        {({ reset }) => (
          <ErrorBoundary fallbackRender={({ error, resetErrorBoundary }) => <ErrorPage error={error} onReset={resetErrorBoundary} />} onReset={reset}>
            <Suspense fallback={<ProviderLoadingBridge />}>
              <UserContextProvider>
                <DesktopPreferencesProvider>
                  <StartupOnboardingBridge />
                  <ThemedProviders>
                    <ThemeHost>
                      <PlatformAccessProvider>{children}</PlatformAccessProvider>
                    </ThemeHost>
                  </ThemedProviders>
                </DesktopPreferencesProvider>
              </UserContextProvider>
            </Suspense>
          </ErrorBoundary>
        )}
      </QueryErrorResetBoundary>
      {import.meta.env.DEV ? <DebugPanel /> : null}
    </QueryClientProvider>
  );
};
