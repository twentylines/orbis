import { Link, useLocation, useNavigate } from 'react-router';
import { RouteHeaderToolbar } from '@/desktop/route-header-toolbar';
import { useEffect, useId, useRef } from 'react';
import { getInstalledAppsOptions, getLinksOptions } from '@/api-client/@tanstack/react-query.gen';
import { EmptyPage } from '@/components/empty-page/empty-page';
import type { CustomLink } from '@/types/app.types';
import { useSuspenseQuery } from '@tanstack/react-query';
import { AppTile } from '../components/app-tile/app-tile';
import { LinkTile } from '../components/link-tile/link-tile';
import { ButtonTile } from '../components/button-tile/button-tile';
import { IconAdjustmentsHorizontal, IconLayoutGridAdd, IconLinkPlus } from '@tabler/icons-react';
import { DropdownMenuChevron } from '@/components/ui/DropdownMenu/DropdownMenu';
import { useTranslation } from 'react-i18next';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { AddLinkDialog } from '../components/dialogs/add-link/add-link-dialog';
import '@/styles/app-grid.css';
import { useAppContext } from '@/context/app-context';
import { ActionBar } from '@/components/action-bar/action-bar';
import clsx from 'clsx';
import { RestartAllButton, StartAllButton, StopAllButton } from '../components/batch-actions-dialog/batch-actions-dialog';
import { useContainerTelemetry } from '@/desktop/containers';
import { DockerAppsSection } from '../components/docker-apps/docker-apps';
import { useOpenedApps } from '@/desktop/app-launcher';
import { selectLibraryApps } from '@/desktop/app-library';
import { AppLibraryControls, useLibraryFilters } from '@/desktop/app-library-controls';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useCluster } from '@/desktop/cluster';
import { ClusterApps } from '@/desktop/cluster-views';
import { useStorePreview } from './store-preview-context';
import { appsReturnPath } from './store-preview-navigation';
import { appDestinations } from '@/desktop/app-destinations';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { appOpeningMode, primaryAppAddress } from '@/desktop/app-opening';
import { useDesktopDisplay } from '@/desktop/preferences';
import { useBlockedAppEmbeds } from '@/desktop/app-embedding';
import { AppClientConnection } from '../components/app-client-connection/app-client-connection';

export default () => {
  const cluster = useCluster();
  if (cluster.merged || (cluster.selectedServer && !cluster.selectedServer.local)) return <ClusterApps />;
  return <LocalApps />;
};

function LocalApps() {
  const { preferences } = useDesktopDisplay();
  const blockedEmbeds = useBlockedAppEmbeds();
  const { filters, change } = useLibraryFilters();
  const opened = useOpenedApps();
  const visible = useWindowVisible();
  const location = useLocation();
  const preview = useStorePreview();
  const containers = useContainerTelemetry('health');
  const { data: apps } = useSuspenseQuery({
    ...getInstalledAppsOptions(),
    staleTime: 15000,
    refetchInterval: visible ? 15000 : false,
    refetchIntervalInBackground: false,
  });

  const { data: links } = useSuspenseQuery({
    ...getLinksOptions(),
  });

  const { userSettings } = useAppContext();

  const addLinkDisclosure = useDisclosure();
  const linkAnchor = useRef<HTMLButtonElement>(null);
  const openLink = (event: React.MouseEvent<HTMLButtonElement>) => {
    linkAnchor.current = event.currentTarget;
    addLinkDisclosure.open();
  };
  const batchActions = useDisclosure();
  const batchActionsId = useId();
  const batchAnchor = useRef<HTMLDivElement>(null);
  const batchPanel = useRef<HTMLDivElement>(null);
  const batchOpen = batchActions.isOpen;
  const closeBatch = batchActions.close;
  useEffect(() => {
    if (!batchOpen) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !batchAnchor.current?.contains(event.target)) closeBatch();
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      closeBatch();
      batchAnchor.current?.querySelector('button')?.focus();
    };
    const selected = (event: MouseEvent) => {
      if (event.target instanceof Element && batchPanel.current?.contains(event.target) && event.target.closest('button')) closeBatch();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', dismissOnEscape);
    document.addEventListener('click', selected);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', dismissOnEscape);
      document.removeEventListener('click', selected);
    };
  }, [batchOpen, closeBatch]);
  const navigate = useNavigate();
  const { t } = useTranslation();

  const { installed } = apps;
  const { links: customLinks = [] } = links;
  const matching = selectLibraryApps(
    installed.map((entry) => ({
      key: entry.info.urn,
      name: entry.info.name,
      categories: entry.info.categories,
      installedAt: entry.app.createdAt * 1000,
      searchText: entry.info.short_desc,
      entry,
    })),
    filters,
    opened,
  );
  const matchingLinks = selectLibraryApps(
    customLinks.map((entry) => ({ key: `link:${entry.id}`, name: entry.title, searchText: entry.description ?? undefined, entry })),
    filters,
    opened,
  );

  const access = usePlatformAccess();
  const renderApp = ({ info, app, metadata }: (typeof installed)[number]) => {
    const versionIsIgnored = app.ignoredVersion === metadata.latestVersion;
    const updateAvailable = Number(app.version) < Number(metadata.latestVersion) && !versionIsIgnored;

    const [appName, storeId] = info.urn.split(':');
    const url = primaryAppAddress(appDestinations({ info, app, metadata }, userSettings, window.location.hostname, access), window.location.origin);
    const opensInTab = Boolean(
      url && (appOpeningMode(preferences.appLaunch, info.urn, url, window.location.origin, true) === 'tab' || blockedEmbeds[info.urn]?.url === url),
    );
    const showPrivateConnection =
      access.restricted &&
      app.status === 'running' &&
      (info.no_gui === true || access.tcpEndpoints?.has(info.urn) || access.udpEndpoints?.has(info.urn));
    const cardClass = 'col-sm-6 col-lg-4 app-link p-2 pt-0 pb-0 mb-0';

    const card = (
      <Link
        key={app.id}
        ref={preview?.onCardMount}
        to={`/apps/${storeId === '_user' ? '' : `${encodeURIComponent(storeId ?? '')}/`}${encodeURIComponent(appName ?? '')}${appsReturnPath(null, location.search).slice('/apps'.length)}`}
        state={preview?.nextHistory()}
        preventScrollReset
        data-store-app={info.urn}
        aria-controls={preview?.split ? preview.previewId : undefined}
        aria-expanded={preview?.split ? preview.selectedUrn === info.urn : undefined}
        className={showPrivateConnection ? 'app-link' : cardClass}
      >
        <AppTile
          key={info.urn}
          status={app.status}
          info={info}
          updateAvailable={updateAvailable}
          pendingRestart={app.pendingRestart}
          opensInTab={opensInTab}
          recentlyInstalled={app.createdAt * 1000 > Date.now() - 7 * 86400000}
          docker={{ data: containers.data, stale: containers.isError }}
        />
      </Link>
    );
    return showPrivateConnection ? (
      <div key={app.id} className={`${cardClass} app-client-card`}>
        {card}
        <AppClientConnection urn={info.urn} name={info.name} />
      </div>
    ) : (
      card
    );
  };

  const renderLink = (link: CustomLink) => {
    return (
      <Link key={link.id} to={link.url} target="_blank" className="col-sm-6 col-lg-4 app-link p-2 pt-0 pb-0 mb-0">
        <LinkTile key={link.id} link={link} />
      </Link>
    );
  };

  const library = (
    <div key="library" className="orbis-managed-apps">
      {installed.length || customLinks.length ? (
        <RouteHeaderToolbar>
          <section className="app-library-add-actions" aria-label="Add to your library">
            <button type="button" className="btn" onClick={() => navigate('/apps/create')}>
              <IconLayoutGridAdd size={18} aria-hidden="true" />
              <span className="orbis-control-label">Add custom app</span>
            </button>
            <button type="button" className="btn" onClick={openLink}>
              <IconLinkPlus size={18} aria-hidden="true" />
              <span className="orbis-control-label">Add external link</span>
            </button>
          </section>
        </RouteHeaderToolbar>
      ) : null}
      <AppLibraryControls filters={filters} change={change} categories={installed.flatMap(({ info }) => info.categories ?? [])} />
      <div className="app-library-meta">
        <output className="app-library-results orbis-control-label">
          {matching.length} of {installed.length} apps{matchingLinks.length ? ` · ${matchingLinks.length} links` : ''}
        </output>
        <div ref={batchAnchor} className={clsx('desktop-batch-controls', { 'd-none': installed.length <= 1 })} data-open={batchActions.isOpen}>
          <button type="button" aria-expanded={batchActions.isOpen} aria-controls={batchActionsId} onClick={() => batchActions.toggle()}>
            <IconAdjustmentsHorizontal size={17} aria-hidden="true" />
            <span className="orbis-control-label">Manage Orbis apps</span>
            <DropdownMenuChevron />
          </button>
          <div
            ref={batchPanel}
            id={batchActionsId}
            hidden={!batchActions.isOpen}
            className="orbis-popup-surface"
            data-state={batchActions.isOpen ? 'open' : 'closed'}
          >
            <ActionBar className="app-library-batch-actions">
              <ActionBar.Left>
                <StartAllButton />
              </ActionBar.Left>
              <ActionBar.Center>
                <StopAllButton />
              </ActionBar.Center>
              <ActionBar.Right>
                <RestartAllButton />
              </ActionBar.Right>
            </ActionBar>
          </div>
        </div>
      </div>
      {installed.length === 0 && customLinks.length === 0 ? (
        <EmptyPage
          title="No apps in the Orbis library"
          subtitle="Install an app or add a custom app. Other Docker apps are listed separately."
          redirectPath="/app-store"
          actionLabel="MY_APPS_EMPTY_ACTION"
          extraContent={
            <div className="app-library-empty-actions">
              <ButtonTile
                title={t('CUSTOM_APP_ADD_TITLE')}
                subtitle="Configure Docker services"
                action={() => navigate('/apps/create')}
                icon={<IconLayoutGridAdd size={32} stroke={1.5} />}
              />
              <ButtonTile
                title={t('LINKS_ADD_TITLE')}
                subtitle="Link to a website"
                action={openLink}
                icon={<IconLinkPlus size={32} stroke={1.5} />}
              />
            </div>
          }
        />
      ) : (
        <>
          <div className="row row-cards desktop-installed-grid" data-testid="apps-list">
            {matching.map(({ entry }) => renderApp(entry))}
            {matching.length === 0 ? (
              <p className="app-library-empty">No apps match these filters. Clear the search or choose another category.</p>
            ) : null}
          </div>
          {matchingLinks.length ? (
            <section className="app-library-links" aria-label="External links">
              <h2>External links</h2>
              <div className="row row-cards desktop-installed-grid">{matchingLinks.map(({ entry }) => renderLink(entry))}</div>
            </section>
          ) : null}
        </>
      )}
    </div>
  );
  const dockerApps = <DockerAppsSection key="docker-apps" filters={filters} target={location.hash} />;

  return (
    <div className={clsx('orbis-app-library', { 'is-empty': installed.length === 0 })}>
      {installed.length === 0 ? [dockerApps, library] : [library, dockerApps]}
      <AddLinkDialog anchor={linkAnchor} isOpen={addLinkDisclosure.isOpen} onClose={() => addLinkDisclosure.close()} />
    </div>
  );
}
