import type { PropsWithChildren, ReactNode } from 'react';
import './layout.css';
import { useDesktopDisplay } from '@/desktop/preferences';
import { DesktopWallpaper } from '@/desktop/wallpaper';

type BaseDashboardLayoutProps = PropsWithChildren<{
  header: ReactNode;
  pageTitle?: ReactNode;
  layoutActions?: ReactNode;
  showPageHeader?: boolean;
  startupReady?: boolean;
}>;

export const BaseDashboardLayout = ({
  header,
  pageTitle,
  layoutActions,
  showPageHeader = true,
  startupReady = true,
  children,
}: BaseDashboardLayoutProps) => {
  const { preferences, resolvedMode } = useDesktopDisplay();
  return (
    <div
      part="desktop"
      className="desktop desktop-guest orbis-theme"
      data-startup-ready={startupReady}
      data-desktop-mode={resolvedMode}
      data-desktop-preset={preferences.preset}
      data-desktop-wallpaper={preferences.wallpaper}
    >
      <DesktopWallpaper />
      {header}
      <main className="desktop-guest-main">
        {showPageHeader && (
          <div className="page-header d-print-none">
            <div className="container-xl">
              <div className="row g-2 align-items-center">
                <div className="col">{pageTitle}</div>
                {layoutActions && <div className="col-auto ms-auto">{layoutActions}</div>}
              </div>
            </div>
          </div>
        )}
        <div className="page-body">
          <div className="container-xl">{children}</div>
        </div>
      </main>
    </div>
  );
};
