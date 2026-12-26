import { Link, useLocation, useNavigate } from 'react-router';
import { RouteHeaderToolbar } from '@/desktop/route-header-toolbar';
import { Suspense, useRef } from 'react';
import { getInstalledAppsOptions, getLinksOptions } from '@/api-client/@tanstack/react-query.gen';
import { EmptyPage } from '@/components/empty-page/empty-page';
import type { CustomLink } from '@/types/app.types';
import { useSuspenseQuery } from '@tanstack/react-query';
import { AppTile } from '../components/app-tile/app-tile';
import { LinkTile } from '../components/link-tile/link-tile';
import { ButtonTile } from '../components/button-tile/button-tile';
import { IconLayoutGridAdd, IconLinkPlus } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';

const addLinkDialog = createLazy(
  () => import('../components/dialogs/add-link/add-link-dialog'),
  (module) => module.AddLinkDialog,
);
const AddLinkDialog = addLinkDialog.Component;
const clusterApps = createLazy(
  () => import('@/desktop/cluster-views'),
  (module) => module.ClusterApps,
);
const ClusterApps = clusterApps.Component;
const pairedServerApps = createLazy(
  () => import('@/desktop/cluster-views'),
  (module) => module.PairedServerApps,
);
const PairedServerApps = pairedServerApps.Component;
const appClientConnection = createLazy(
  () => import('../components/app-client-connection/app-client-connection'),
  (module) => module.AppClientConnection,
);
const AppClientConnection = appClientConnection.Component;
import '@/styles/app-grid.css';
import { useAppContext } from '@/context/app-context';
import clsx from 'clsx';
import { BatchActionsMenu } from '../components/batch-actions-dialog/batch-actions-dialog';
import { useContainerTelemetry } from '@/desktop/containers';
import { DockerAppsSection } from '../components/docker-apps/docker-apps';
import { useOpenedApps } from '@/desktop/app-launcher';
import { selectLibraryApps } from '@/desktop/app-library';
import { AppLibraryControls, useLibraryFilters } from '@/desktop/app-library-controls';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useCluster, type ClusterServer } from '@/desktop/cluster';
import { useClusterApps, usePairedServers } from '@/desktop/paired-apps';
import { ShownModules, useShownModules } from '@/desktop/shown-modules';
import { appsSection, appsSections } from './apps-sections';
import { useStorePreview } from './store-preview-context';
import { appsReturnPath } from './store-preview-navigation';
import { appDestinations } from '@/desktop/app-destinations';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { appOpeningMode, primaryAppAddress } from '@/desktop/app-opening';
import { useDesktopDisplay } from '@/desktop/preferences';
import { useBlockedAppEmbeds } from '@/desktop/app-embedding';

export default () => {
  const cluster = useCluster();
  useIdlePreload(clusterApps.preload, (cluster.data?.servers.length ?? 0) > 1);
  const paired = usePairedServers();
  if (cluster.selectedServer && !cluster.selectedServer.local)
    return (
      <Suspense fallback={null}>
        <ClusterApps />
      </Suspense>
    );
  // A member has no server switcher, so the apps of its admin server are always below its own.
  return <LocalApps paired={cluster.merged || cluster.data?.role === 'member' ? paired : []} />;
};

function LocalApps({ paired }: { paired: ClusterServer[] }) {
  const { preferences } = useDesktopDisplay();
  const blockedEmbeds = useBlockedAppEmbeds();
  const { filters, change } = useLibraryFilters();
  const opened = useOpenedApps();
  const visible = useWindowVisible();
  const location = useLocation();
  const current = appsSection(location.search);
  const shown = useShownModules('apps', current);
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
    staleTime: 5000,
  });

  const { userSettings } = useAppContext();

  const addLinkDisclosure = useDisclosure();
  const addLinkOpened = useOpenedOnce(addLinkDisclosure.isOpen);
  useIdlePreload(addLinkDialog.preload);
  const linkAnchor = useRef<HTMLButtonElement>(null);
  const openLink = (event: React.MouseEvent<HTMLButtonElement>) => {
    linkAnchor.current = event.currentTarget;
    addLinkDisclosure.open();
  };
  const navigate = useNavigate();
  const { t } = useTranslation();

  const lists = useClusterApps(paired);
  const { installed } = apps;
  const categories = [
    ...installed.flatMap(({ info }) => info.categories ?? []),
    ...lists.flatMap(({ apps }) => apps.flatMap(({ entry }) => entry.info.categories ?? [])),
  ];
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
          selected={preview?.split === true && preview.selectedUrn === info.urn}
          recentlyInstalled={app.createdAt * 1000 > Date.now() - 7 * 86400000}
          docker={{ data: containers.data, stale: containers.isError }}
        />
      </Link>
    );
    return showPrivateConnection ? (
      <div key={app.id} className={`${cardClass} app-client-card`}>
        {card}
        <Suspense fallback={null}>
          <AppClientConnection urn={info.urn} name={info.name} />
        </Suspense>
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

  const empty = installed.length === 0 && customLinks.length === 0 && !paired.length;
  const library = (
    <div key="library" className="orbis-managed-apps">
      {empty ? null : (
        <RouteHeaderToolbar>
          <section className="app-library-add-actions" aria-label="Add to your library">
            <button part="button" type="button" className="btn" onClick={() => navigate('/apps/create')}>
              <IconLayoutGridAdd size={18} aria-hidden="true" />
              <span className="orbis-control-label">Add custom app</span>
            </button>
            <button
              part="button"
              type="button"
              className="btn"
              onPointerEnter={addLinkDialog.preload}
              onFocus={addLinkDialog.preload}
              onClick={openLink}
            >
              <IconLinkPlus size={18} aria-hidden="true" />
              <span className="orbis-control-label">Add external link</span>
            </button>
          </section>
        </RouteHeaderToolbar>
      )}
      <AppLibraryControls filters={filters} change={change} categories={categories} />
      <div className="app-library-meta">
        <output className="app-library-results orbis-control-label">
          {matching.length} of {installed.length} apps{paired.length ? ` on ${preferences.serverName}` : ''}
          {matchingLinks.length ? ` · ${matchingLinks.length} links` : ''}
        </output>
        {installed.length > 1 ? <BatchActionsMenu /> : null}
      </div>
      {empty ? (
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
            {!paired.length && matching.length === 0 ? (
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
  const pairedApps = paired.length ? (
    <Suspense fallback={null}>
      <PairedServerApps lists={lists} filters={filters} />
    </Suspense>
  ) : null;
  const linkDialog = addLinkOpened ? (
    <Suspense fallback={null}>
      <AddLinkDialog anchor={linkAnchor} isOpen={addLinkDisclosure.isOpen} onClose={() => addLinkDisclosure.close()} />
    </Suspense>
  ) : null;

  if (shown) {
    const parts = { library, docker: dockerApps, paired: pairedApps };
    return (
      <>
        <ShownModules
          page="apps"
          shown={shown}
          modules={appsSections.map(({ id, label }) => ({
            id,
            label,
            available: parts[id] !== null,
            headed: true,
            render: () => <div className="orbis-app-library">{parts[id]}</div>,
          }))}
          current={current}
          open={(id) => void navigate(`/apps?section=${id}`)}
          back={{ label: 'All apps', run: () => void navigate('/apps') }}
        />
        {linkDialog}
      </>
    );
  }

  return (
    <div className={clsx('orbis-app-library', { 'is-empty': !paired.length && installed.length === 0 })}>
      {!paired.length && installed.length === 0 ? [dockerApps, library] : [library, dockerApps]}
      {pairedApps}
      {linkDialog}
    </div>
  );
}
