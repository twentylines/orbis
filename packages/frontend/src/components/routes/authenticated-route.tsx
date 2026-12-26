import { ReceiverRequestProvider } from '@/modules/host-transfer/receiver-request-context';
import { AppContextProvider } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import { QueryErrorResetBoundary } from '@tanstack/react-query';
import { Suspense, useMemo } from 'react';
import shell from '@/styles/shell.css?url';
import { createLazy } from '@/lib/lazy-component';

const guestDashboard = createLazy(
  () => import('@/modules/dashboard/pages/guest-dashboard'),
  (module) => module.GuestDashboard,
);
const GuestDashboard = guestDashboard.Component;
import { ErrorBoundary } from 'react-error-boundary';
import { Navigate, useLocation, useOutlet } from 'react-router';
import { ErrorPage } from '../error/error-page';
import { DashboardLayout, DashboardLayoutSuspense } from '../layouts/dashboard/layout';
import { SSEProvider } from '../providers/sse/sse-provider';
import { RouteWrapper } from './route-wrapper';
import { openPages } from '@/desktop/open-pages';
import { safeReturnTo } from '@/desktop/secure-access';
import { authenticatedSessionId } from '@/components/startup/auth-session-navigation';

export const links = () => [{ rel: 'stylesheet', href: shell }];

export default () => {
  const { isLoggedIn, isGuestDashboardEnabled } = useUserContext();
  const { pathname, search, hash } = useLocation();
  const outlet = useOutlet();

  const signInRedirect = useMemo(() => {
    if (isLoggedIn || isGuestDashboardEnabled) return null;
    const shown = openPages()?.place() ?? { pathname, search, hash };
    const target = safeReturnTo(shown.pathname + shown.search + shown.hash);
    let sessionId: string | null = null;
    try {
      sessionId = authenticatedSessionId(window.sessionStorage);
    } catch {
      /* Storage is optional. */
    }
    // Keep Navigate's state stable while its login route loader is pending.
    return {
      to: target ? `/login?${new URLSearchParams({ return_to: target })}` : '/login',
      state: sessionId && target ? { orbisSessionRecovery: target, orbisSessionId: sessionId } : null,
    };
  }, [isLoggedIn, isGuestDashboardEnabled, pathname, search, hash]);
  if (signInRedirect) return <Navigate {...signInRedirect} replace />;

  if (isGuestDashboardEnabled && !isLoggedIn) {
    return (
      <Suspense fallback={null}>
        <GuestDashboard />
      </Suspense>
    );
  }

  return (
    <RouteWrapper>
      <QueryErrorResetBoundary>
        {({ reset }) => (
          <ErrorBoundary
            resetKeys={[pathname]}
            fallbackRender={({ error, resetErrorBoundary }) => <ErrorPage error={error} onReset={resetErrorBoundary} />}
            onReset={reset}
          >
            <Suspense fallback={<DashboardLayoutSuspense />}>
              <AppContextProvider>
                <ReceiverRequestProvider>
                  <SSEProvider>
                    <Suspense fallback={<DashboardLayout />}>
                      <DashboardLayout>{outlet}</DashboardLayout>
                    </Suspense>
                  </SSEProvider>
                </ReceiverRequestProvider>
              </AppContextProvider>
            </Suspense>
          </ErrorBoundary>
        )}
      </QueryErrorResetBoundary>
    </RouteWrapper>
  );
};
