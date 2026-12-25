import { createContext, useContext } from 'react';
import { Outlet, useLocation, useMatches, useRevalidator } from 'react-router';
import { DesktopRouteContent, hasOwnHeading } from '@/components/layouts/dashboard/route-content';
import { Button } from '@/components/ui/Button';
import { PageTitle } from '@/components/page-title/page-title';
import { ReloadOffer } from '@/desktop/reload-offer';
import { RouteSurface } from '@/desktop/route-surface';
import { pageAt, pageDetails } from './page-registry';

/** The title of the window around a page, so that a category window is headed by its category. */
export const WindowTitleContext = createContext('');

export function WindowPage() {
  const { pathname } = useLocation();
  const matches = useMatches();
  const title = useContext(WindowTitleContext);
  const page = pageAt(pathname);
  if (!page) return null;
  const details = pageDetails(page);
  const label = title || details?.label || 'Orbis';
  if (page === 'home')
    return (
      <div className="desktop-view desktop-view-home">
        <DesktopRouteContent label={label}>
          <Outlet />
        </DesktopRouteContent>
      </div>
    );
  return (
    <RouteSurface section={pathname} label={label} icon={details ? <details.Icon size={19} stroke={1.8} /> : null}>
      {!hasOwnHeading(matches) && pathname.split('/').filter(Boolean).length > 1 ? (
        <div className="desktop-route-title">
          <PageTitle />
        </div>
      ) : null}
      <DesktopRouteContent label={label}>
        <Outlet />
      </DesktopRouteContent>
    </RouteSurface>
  );
}

export function WindowPageError() {
  const { revalidate } = useRevalidator();
  return (
    <output className="desktop-section-unavailable">
      <span>This section could not be loaded.</span>
      <Button onClick={() => void revalidate()}>Retry</Button>
      <ReloadOffer />
    </output>
  );
}
