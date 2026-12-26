import { lastPortChange } from '@/desktop/port-changes';
import { useStorePreview } from '../../pages/store-preview-context';
import { nextStorePreviewHistory, type StorePreviewHistory } from '../../pages/store-preview-navigation';
import { workingStates } from '@/desktop/app-task';
import { useDockBack } from '@/desktop/dock-back';
import { usePageArrangement } from '@/desktop/page-modules';
import { AppLogo } from '@/components/app-logo/app-logo';
import { appHealthSnapshot, displayedAppStatus } from '@/desktop/container-health';
import { useAppContext } from '@/context/app-context';
import { useContainerTelemetry } from '@/desktop/containers';
import { taskIsActive, useTasks } from '@/desktop/tasks';
import type { AppDetails, AppInfo, AppMetadata } from '@/types/app.types';
import { IconActivity, IconArrowLeft } from '@tabler/icons-react';
import { lazy, Suspense, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { AppStatus } from '../../components/app-status/app-status';
import { UnfinishedUpdate } from '../../components/unfinished-update/unfinished-update';
import { AppActions } from '../app-actions/app-actions';
import { AppDetailsTabs } from '../app-details-tabs/app-details-tabs';
import './app-workspace.css';
import { AppSource, AppStoreName } from '../../components/app-source/app-source';
import { AppCatalogueDetails } from '../../components/store-discover/app-catalogue-details';

export type Props = { info: AppInfo; app?: AppDetails | null; metadata: AppMetadata; logo?: ReactNode };

const DrawnApp = lazy(() => import('./drawn-app'));

export function AppWorkspace(props: Props) {
  const arrangement = usePageArrangement('app');
  if (!arrangement) return <OwnWorkspace {...props} />;
  return (
    <Suspense fallback={null}>
      <DrawnApp {...props} />
    </Suspense>
  );
}

function OwnWorkspace({ info, app, metadata, logo }: Props) {
  const { userSettings, user } = useAppContext();
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const preview = useStorePreview();
  const [, setParams] = useSearchParams();
  const containers = useContainerTelemetry('health', Boolean(app && app.status !== 'missing'));
  const tasks = useTasks();
  const notice = app ? lastPortChange(tasks.data?.tasks, info.urn, info.name, app.port) : undefined;
  const active = tasks.data?.tasks.filter((task) => task.appUrn === info.urn && taskIsActive(task)) ?? [];
  const storeId = info.urn.split(':')[1];
  const fromStore = location.pathname.startsWith('/app-store/');
  const updateAvailable = app && app.version < metadata.latestVersion && app.ignoredVersion !== metadata.latestVersion;
  const back = preview?.closePath ?? (fromStore ? `/app-store/${encodeURIComponent(storeId ?? '')}` : '/apps');
  const section = fromStore ? t('HEADER_APP_STORE') : t('HEADER_APPS');
  const docked = useDockBack(preview?.split ? null : `Back to ${section}`, () => (preview ? preview.close() : void navigate(back)));

  return (
    <div ref={preview?.onDetailsMount} className="app-workspace" data-testid="app-details">
      {docked ? null : (
        <Link
          className="app-workspace-back"
          to={back}
          onClick={
            preview
              ? (event) => {
                  if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                    event.preventDefault();
                    preview.close();
                  }
                }
              : undefined
          }
        >
          <IconArrowLeft size={16} aria-hidden="true" />
          <span className="orbis-control-label">{section}</span>
        </Link>
      )}
      <header className="app-workspace-hero">
        <div className="app-workspace-logo">{logo ?? <AppLogo urn={info.urn} size={96} alt="" />}</div>
        <div className="app-workspace-identity">
          <h2>{info.name}</h2>
          <p>{info.short_desc}</p>
          <div className="app-workspace-state">
            <span className="app-workspace-lifecycle">
              {app && app.status !== 'missing' ? (
                <AppStatus status={displayedAppStatus(app.status, appHealthSnapshot(containers.data, info.urn, containers.isError))} />
              ) : (
                'Not installed'
              )}
            </span>
            {fromStore && (!app || app.status === 'missing') ? <AppSource urn={info.urn} /> : null}
          </div>
        </div>
        <div className="app-workspace-controls">
          <AppActions app={app} metadata={metadata} info={info} localDomain={userSettings.localDomain} sslPort={userSettings.sslPort} />
        </div>
      </header>
      {app && workingStates.includes(app.status) ? <AppJobProgress key={`${user.id}:${info.urn}`} owner={String(user.id)} appUrn={info.urn} /> : null}
      {app && (app.status === 'running' || app.status === 'stopped') ? <UnfinishedUpdate appUrn={info.urn} name={info.name} /> : null}
      {notice ? (
        <div className="app-workspace-notices">
          <span>{notice}</span>
        </div>
      ) : null}
      <dl className="app-workspace-facts">
        <div>
          <dt>{t('APP_DETAILS_VERSION')}</dt>
          <dd>{info.version || 'Unavailable'}</dd>
        </div>
        <div>
          <dt>Store</dt>
          <dd>{storeId === '_user' ? 'Custom application' : <AppStoreName urn={info.urn} />}</dd>
        </div>
        <div>
          <dt>{t('APP_DETAILS_AUTHOR')}</dt>
          <dd>{info.author || 'Not provided'}</dd>
        </div>
        <div>
          <dt>Architecture</dt>
          <dd>{info.supported_architectures?.join(' · ') || 'Not specified'}</dd>
        </div>
      </dl>
      {app?.pendingRestart || updateAvailable ? (
        <div className="app-workspace-notices">
          {app?.pendingRestart ? <span>Configuration changed · restart required</span> : null}
          {updateAvailable ? <span>Update available · {metadata.latestDockerVersion || `revision ${metadata.latestVersion}`}</span> : null}
        </div>
      ) : null}
      {active.length ? (
        <button
          type="button"
          className="app-workspace-operation"
          onClick={() =>
            setParams(
              (previous) => {
                const next = new URLSearchParams(previous);
                next.set('tab', 'operations');
                return next;
              },
              {
                preventScrollReset: true,
                state:
                  preview?.nextHistory() ??
                  (fromStore ? nextStorePreviewHistory(location.state as StorePreviewHistory | null, location.search, true) : location.state),
              },
            )
          }
        >
          <IconActivity size={18} aria-hidden="true" />
          <span>
            {active.length} operation{active.length === 1 ? '' : 's'} in progress
          </span>
        </button>
      ) : null}
      <AppCatalogueDetails info={info} />
      <AppDetailsTabs key={info.urn} info={info} app={app} metadata={metadata} />
    </div>
  );
}
import { AppJobProgress } from '../../components/app-job-progress/app-job-progress';
