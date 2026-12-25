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
  onInstall,
  onPrepareInstall,
  lastElementRef,
}: {
  apps: AppInfoSimple[];
  inactive?: boolean;
  canInstall?: boolean;
  installedApps?: ReadonlySet<string>;
  pendingApps?: ReadonlySet<string>;
  onPrepareInstall?: (app: AppInfoSimple) => void;
  onInstall?: (app: AppInfoSimple, trigger: HTMLButtonElement) => void;
  lastElementRef: (node: HTMLDivElement) => void;
}) {
  const install = useRef(onInstall);
  useLayoutEffect(() => {
    install.current = onInstall;
  }, [onInstall]);
  const requestInstall = useCallback((app: AppInfoSimple, trigger: HTMLButtonElement) => install.current?.(app, trigger), []);

  // Appending pages doesn't move the existing rows. Let native grid place them
  // without measuring every card during the user's scroll gesture.
  const isPending = (app: AppInfoSimple) => Boolean(pendingApps && [app, ...(app.sources ?? [])].some(({ urn }) => pendingApps.has(urn)));
  const tiles = apps.map((app, index) => (
    <div key={app.urn} ref={index === apps.length - 1 ? lastElementRef : null} className="orbis-store-grid-item">
      <CatalogueTile
        app={app}
        isLoading={false}
        catalogueRow
        installed={installedApps?.has(app.urn)}
        pending={isPending(app)}
        quickInstall={canInstall && !installedApps?.has(app.urn) && !isPending(app)}
        onPrepareInstall={onPrepareInstall}
        onInstall={onInstall ? requestInstall : undefined}
      />
    </div>
  ));

  return (
    <div part="list" className="orbis-store-grid" inert={inactive || undefined}>
      {tiles}
    </div>
  );
});

export function StoreCatalogueSkeleton() {
  return (
    <div className="orbis-store-grid" aria-hidden="true" inert>
      {Array.from({ length: 10 }, (_, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Static placeholder slots have no data identity.
        <div className="orbis-store-grid-item" key={index}>
          <div className="app-tile orbis-store-tile orbis-store-tile-catalogue">
            <span className="orbis-skeleton orbis-store-placeholder-logo" />
            <div className="orbis-store-tile-copy">
              <div className="orbis-store-tile-title">
                <h3>
                  <span className="orbis-skeleton orbis-store-placeholder-title" />
                </h3>
              </div>
              <div className="orbis-store-tile-description">
                <span className="orbis-skeleton" />
                <span className="orbis-skeleton" />
              </div>
              <div className="orbis-store-tile-footer">
                <span />
                <span className="orbis-skeleton orbis-store-install-slot" />
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
