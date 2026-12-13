import { UserContextProvider } from '@/context/user-context';
import { QueryClientProvider, QueryErrorResetBoundary } from '@tanstack/react-query';
import { createAppQueryClient } from '@/lib/query-client';
import { type PropsWithChildren, Suspense, useLayoutEffect, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { ErrorPage } from '../error/error-page';
import { I18nProvider } from './i18n/i18n-provider';
import { ThemeProvider } from './theme/theme-provider';
import { DebugPanel } from '../debug-panel/debug-panel';
import { DesktopPreferencesProvider, useDesktopPreferences } from '@/desktop/preferences';
import { useStartupReady, useStartupSession } from '@/components/startup/startup-boundary';
import { PlatformAccessProvider } from '@/desktop/platform-access-context';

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
  const { resolvedMode } = useDesktopPreferences();
  return (
    <ThemeProvider colourMode={resolvedMode}>
      <I18nProvider>{children}</I18nProvider>
    </ThemeProvider>
  );
};

export const Providers = ({ children }: PropsWithChildren) => {
  const [queryClient] = useState(createAppQueryClient);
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
                    <PlatformAccessProvider>{children}</PlatformAccessProvider>
                  </ThemedProviders>
                </DesktopPreferencesProvider>
              </UserContextProvider>
            </Suspense>
          </ErrorBoundary>
        )}
      </QueryErrorResetBoundary>
      <DebugPanel />
    </QueryClientProvider>
  );
};
