import { memo, useCallback, useLayoutEffect, useRef } from 'react';
import type { AppInfoSimple } from '@/types/app.types';
import { StoreTile } from '../components/store-tile/store-tile';

const CatalogueTile = memo(StoreTile);

export const StoreCatalogue = memo(function StoreCatalogue({
  apps,
  inactive = false,
  canInstall = false,
  installedApps,
  pendingApps,
  installLoadingUrn,
  onInstall,
  lastElementRef,
}: {
  apps: AppInfoSimple[];
  inactive?: boolean;
  canInstall?: boolean;
  installedApps?: ReadonlySet<string>;
  pendingApps?: ReadonlySet<string>;
  installLoadingUrn?: string | null;
  onInstall?: (app: AppInfoSimple) => void;
  lastElementRef: (node: HTMLDivElement) => void;
}) {
  const install = useRef(onInstall);
  useLayoutEffect(() => {
    install.current = onInstall;
  }, [onInstall]);
  const requestInstall = useCallback((app: AppInfoSimple) => install.current?.(app), []);

  // Appending pages doesn't move the existing rows. Let native grid place them
  // without measuring every card during the user's scroll gesture.
  const tiles = apps.map((app, index) => (
    <div key={app.urn} ref={index === apps.length - 1 ? lastElementRef : null} className="orbis-store-grid-item">
      <CatalogueTile
        app={app}
        isLoading={false}
        catalogueRow
        installed={installedApps?.has(app.urn)}
        pending={pendingApps?.has(app.urn)}
        quickInstall={canInstall && !installedApps?.has(app.urn) && !pendingApps?.has(app.urn)}
        installLoading={installLoadingUrn === app.urn}
        installDisabled={Boolean(installLoadingUrn)}
        onInstall={onInstall ? requestInstall : undefined}
      />
    </div>
  ));

  return (
    <div className="orbis-store-grid" inert={inactive || undefined}>
      {tiles}
    </div>
  );
});
