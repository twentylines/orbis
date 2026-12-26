import { useUnsavedWork } from '@/desktop/page-frame';
import { appMutationInvalidation } from '@/desktop/app-event-cache';
import { updateAppMetadataMutation } from '@/api-client/@tanstack/react-query.gen';
import { Alert, AlertDescription, AlertHeading, AlertIcon } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { DataGrid } from '@/components/ui/DataGrid/DataGrid';
import { DataGridItem } from '@/components/ui/DataGrid/DataGridItem';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs/tabs';
import type { AppDetails, AppInfo, AppMetadata } from '@/types/app.types';
import { extractAppUrn } from '@/utils/app-helpers';
import type { AppUrn } from '@runtipi/common/types';
import { CURRENT_SCHEMA_VERSION } from '@runtipi/common/schemas/dynamic-compose-version';
import { IconAlertCircle, IconAlertTriangle } from '@tabler/icons-react';
import { useMutation } from '@tanstack/react-query';
import { Suspense, lazy } from 'react';
import React from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { useLocation, useSearchParams } from 'react-router';
import { nextStorePreviewHistory, type StorePreviewHistory } from '../../pages/store-preview-navigation';
import { useStorePreview } from '../../pages/store-preview-context';
import { LateMarkdown } from '@/components/markdown/late-markdown';
import { appDescriptionText } from '../../helpers/app-description';
import { ContainerResources } from '@/components/container-resources/container-resources';
import { AppOperations } from '../app-workspace/app-operations';
import clsx from 'clsx';
import './app-details-tabs.css';

const AppDescriptionEditor = React.lazy(() =>
  import('../../components/app-description-editor/app-description-editor').then((module) => ({ default: module.AppDescriptionEditor })),
);

const AppBackups = lazy(() =>
  import('../app-backups/app-backups').then((module) => ({
    default: module.AppBackups,
  })),
);
const AppLogs = lazy(() => import('../app-logs/app-logs').then((module) => ({ default: module.AppLogs })));
const AppUserConfig = lazy(() =>
  import('../app-user-config/app-user-config').then((module) => ({
    default: module.AppUserConfig,
  })),
);

interface IProps {
  info: AppInfo;
  app?: AppDetails | null;
  metadata?: AppMetadata;
}

export type AppPanel = 'meta' | 'info' | 'resources' | 'operations' | 'backups' | 'logs' | 'user-config';

/** What there is to see of an app, for the tabs of Orbis and for a theme that places each part itself. */
export function useAppPanels({ info, app, metadata }: IProps): { metaTabId: string; installed: boolean; panels: Record<AppPanel, React.ReactNode> } {
  const { t } = useTranslation();

  const urn = extractAppUrn(info.urn as AppUrn);
  const isUserApp = urn.appStoreId === '_user';
  const metaTabId = isUserApp ? 'notes' : 'description';

  const installed = Boolean(app && app.status !== 'missing');
  const [isEditing, setIsEditing] = React.useState(false);
  const [meta, setMeta] = React.useState(info.description);
  const schemaVersion = metadata?.composeSchemaVersion;

  const saveMetaMutation = useMutation({
    meta: { invalidates: appMutationInvalidation(info.urn) },
    ...updateAppMetadataMutation(),
    onSuccess: () => {
      setIsEditing(false);
      toast.success(t('APP_NOTES_SAVE_SUCCESS'));
    },
    onError: () => {
      toast.error(t('APP_ERROR_SAVE_NOTES'));
    },
  });

  useUnsavedWork(isEditing && meta !== info.description && !saveMetaMutation.isPending, { keepsTabs: true });

  const panels: Record<AppPanel, React.ReactNode> = {
    meta: (
      <>
        {info.deprecated && (
          <Alert variant="danger" className="mb-4">
            <AlertIcon>
              <IconAlertCircle stroke={2} />
            </AlertIcon>
            <div>
              <AlertHeading>{t('APP_DETAILS_DEPRECATED_ALERT_TITLE')}</AlertHeading>
              <AlertDescription>{t('APP_DETAILS_DEPRECATED_ALERT_SUBTITLE')}</AlertDescription>
            </div>
          </Alert>
        )}
        <Alert variant="warning" className={clsx('mb-4', { 'd-none': schemaVersion === undefined || schemaVersion >= CURRENT_SCHEMA_VERSION })}>
          <AlertIcon>
            <IconAlertTriangle stroke={2} />
          </AlertIcon>
          <div>
            <AlertHeading>{t('APP_COMPOSE_SCHEMA_OUTDATED_ALERT_TITLE')}</AlertHeading>
            <AlertDescription>
              {t('APP_COMPOSE_SCHEMA_OUTDATED_ALERT_SUBTITLE', {
                version: schemaVersion,
              })}
            </AlertDescription>
          </div>
        </Alert>
        <div part="card" className="card">
          {isUserApp && (
            <div className="card-header d-flex justify-content-between align-items-center">
              <h3 className="mb-0">{t('APP_DETAILS_NOTES')}</h3>
              {!isEditing && (
                <Button variant="outline" onClick={() => setIsEditing(!isEditing)}>
                  {t('EDIT')}
                </Button>
              )}
              {isEditing && (
                <div>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setIsEditing(false);
                      setMeta(info.description);
                    }}
                  >
                    {t('ACTIONS_CANCEL')}
                  </Button>
                  <Button
                    variant="outline"
                    className="ms-2"
                    onClick={() =>
                      saveMetaMutation.mutate({
                        path: { urn: info.urn },
                        body: { data: meta },
                      })
                    }
                    loading={saveMetaMutation.isPending}
                  >
                    {t('SAVE')}
                  </Button>
                </div>
              )}
            </div>
          )}
          <div className="card-body">
            <Suspense fallback={<output className="app-panel-loading">Loading application details…</output>}>
              {isEditing ? (
                <AppDescriptionEditor isEditing meta={meta} setMeta={setMeta} />
              ) : (
                <LateMarkdown content={appDescriptionText(meta)} className="markdown" />
              )}
            </Suspense>
          </div>
        </div>
      </>
    ),
    info: (
      <>
        <DataGrid>
          <DataGridItem title={t('APP_DETAILS_SOURCE_CODE')}>
            <a target="_blank" rel="noreferrer" className="app-detail-link" href={info.source}>
              <span>{t('APP_DETAILS_LINK')}</span>
            </a>
          </DataGridItem>
          <DataGridItem title={t('APP_DETAILS_AUTHOR')}>{info.author}</DataGridItem>
          <DataGridItem title={t('APP_DETAILS_PORT')}>
            <b>{info.port}</b>
          </DataGridItem>
          <DataGridItem title={t('APP_DETAILS_CATEGORIES_TITLE')}>
            {info.categories?.map((c) => (
              <div key={c} className="badge app-detail-tag me-1">
                {t(`APP_CATEGORY_${c.toUpperCase() as Uppercase<typeof c>}`)}
              </div>
            ))}
          </DataGridItem>
          <DataGridItem title={t('APP_DETAILS_VERSION')}>{info.version}</DataGridItem>
          {info.supported_architectures && (
            <DataGridItem title={t('APP_DETAILS_SUPPORTED_ARCH')}>
              {info.supported_architectures.map((a) => (
                <div key={a} className="badge app-detail-tag me-1">
                  {a.toLowerCase()}
                </div>
              ))}
            </DataGridItem>
          )}
          {info.website && (
            <DataGridItem title={t('APP_DETAILS_WEBSITE')}>
              <a target="_blank" rel="noreferrer" className="app-detail-link" href={info.website}>
                <span>{info.website}</span>
              </a>
            </DataGridItem>
          )}
          {app && metadata && (
            <DataGridItem title={t('APP_DETAILS_USER_CONFIG')}>
              <b>{metadata.hasCustomConfig ? t('YES') : t('NO')}</b>
            </DataGridItem>
          )}
        </DataGrid>
      </>
    ),
    resources: (
      <>
        <ContainerResources appUrn={info.urn} />
      </>
    ),
    operations: (
      <>
        <AppOperations appUrn={info.urn} />
      </>
    ),
    backups: (
      <>
        <Suspense fallback={<output className="app-panel-loading">Loading application details…</output>}>
          <AppBackups info={info} status={app?.status ?? 'missing'} />
        </Suspense>
      </>
    ),
    logs: (
      <>
        {app?.status === 'running' ? (
          <Suspense fallback={<output className="app-panel-loading">Loading application details…</output>}>
            <AppLogs key={info.urn} appUrn={info.urn} />
          </Suspense>
        ) : (
          <div className="app-panel-empty">
            <h3>App is not running</h3>
            <p>Start the app to view container logs. Operation output is available in Orbis logs.</p>
            <a href="/settings?tab=logs">Open instance logs</a>
          </div>
        )}
      </>
    ),
    'user-config': (
      <>
        {app && (
          <Suspense fallback={<output className="app-panel-loading">Loading application details…</output>}>
            <AppUserConfig info={info} />
          </Suspense>
        )}
      </>
    ),
  };
  return { metaTabId, installed, panels };
}

export const AppDetailsTabs = (props: IProps) => {
  const { t } = useTranslation();
  const isUserApp = extractAppUrn(props.info.urn as AppUrn).appStoreId === '_user';
  const { metaTabId, installed, panels } = useAppPanels(props);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const preview = useStorePreview();
  const allowedTabs = installed
    ? [metaTabId, 'info', 'backups', 'logs', 'user-config', 'resources', 'operations']
    : [metaTabId, 'info', 'operations'];
  const requestedTab = params.get('tab') || metaTabId;
  const currentTab = allowedTabs.includes(requestedTab) ? requestedTab : metaTabId;

  const handleTabChange = (newTab: string) => {
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.set('tab', newTab);
        return next;
      },
      {
        preventScrollReset: true,
        state:
          preview?.nextHistory() ??
          (location.pathname.startsWith('/app-store/')
            ? nextStorePreviewHistory(location.state as StorePreviewHistory | null, location.search, true)
            : location.state),
      },
    );
  };

  return (
    <Tabs className="app-detail-tabs" value={currentTab} onValueChange={handleTabChange} orientation="horizontal">
      <TabsList aria-label="Application sections">
        <TabsTrigger value={metaTabId}>{isUserApp ? t('APP_DETAILS_NOTES') : t('APP_DETAILS_DESCRIPTION')}</TabsTrigger>
        <TabsTrigger value="resources" disabled={!installed}>
          Resources
        </TabsTrigger>
        <TabsTrigger value="operations">Operations</TabsTrigger>
        <TabsTrigger value="backups" disabled={!installed}>
          {t('APP_BACKUPS_TAB_TITLE')}
        </TabsTrigger>
        <TabsTrigger value="logs" disabled={!installed}>
          {t('APP_LOGS_TAB_TITLE')}
        </TabsTrigger>
        <TabsTrigger value="user-config" disabled={!installed}>
          {t('APP_FILES_TAB_TITLE')}
        </TabsTrigger>
        <TabsTrigger value="info">{t('APP_DETAILS_BASE_INFO')}</TabsTrigger>
      </TabsList>
      <TabsContent value="resources">{panels.resources}</TabsContent>
      <TabsContent value="operations">{panels.operations}</TabsContent>
      <TabsContent value={metaTabId}>{panels.meta}</TabsContent>
      <TabsContent value="backups">{panels.backups}</TabsContent>
      <TabsContent value="info">{panels.info}</TabsContent>
      <TabsContent value="logs">{panels.logs}</TabsContent>
      <TabsContent value="user-config">{panels['user-config']}</TabsContent>
    </Tabs>
  );
};
