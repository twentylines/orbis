import { QueryErrorResetBoundary } from '@tanstack/react-query';
import { Suspense, type PropsWithChildren } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useLocation } from 'react-router';
import { Button } from '@/components/ui/Button';
import { coreWatchIsActive } from '@/desktop/core-update-state';
import { useHostUpdateWatch } from '@/desktop/host-update-watch';
import { ReloadOffer } from '@/desktop/reload-offer';
import { DelayedRouteLoading } from '@/desktop/route-loading';

const headed = new Set([
  'app-details',
  'app-details-store',
  'custom-app',
  'custom-app-create',
  'cluster-app-preview',
  'app-update',
  'app-store-app-update',
  'app-edit',
  'app-edit-custom',
]);
export const hasOwnHeading = (matches: readonly { id: string }[]) => matches.some(({ id }) => headed.has(id));

export function DesktopRouteContent({ children, label }: PropsWithChildren<{ label: string }>) {
  const location = useLocation();
  const { watch } = useHostUpdateWatch();
  return (
    <QueryErrorResetBoundary>
      {({ reset }) => (
        <ErrorBoundary
          onReset={reset}
          resetKeys={[location.pathname + location.search]}
          fallbackRender={({ resetErrorBoundary }) => (
            <output className="desktop-section-unavailable">
              <span>
                {coreWatchIsActive(watch)
                  ? 'The server is restarting. This section will be available when the update finishes.'
                  : 'This section could not be loaded.'}
              </span>
              <Button onClick={resetErrorBoundary}>Retry</Button>
              <ReloadOffer />
            </output>
          )}
        >
          <div className="desktop-route-content">
            <div className="desktop-route-children">
              <Suspense
                fallback={
                  <div className="desktop-route-placeholder">
                    <DelayedRouteLoading label={`Loading ${label.toLowerCase()}…`} />
                  </div>
                }
              >
                {children}
              </Suspense>
            </div>
          </div>
        </ErrorBoundary>
      )}
    </QueryErrorResetBoundary>
  );
}
