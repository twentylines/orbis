import {
  IconBan,
  IconCircleCheck,
  IconDots,
  IconDownload,
  IconEdit,
  IconEraser,
  IconLockOpen,
  IconLock,
  IconPlayerPause,
  IconPlayerPlay,
  IconRefresh,
  IconRotateClockwise,
  IconSettings,
  IconTrash,
} from '@tabler/icons-react';
import type React from 'react';
import { createElement, Fragment, useRef, useState } from 'react';
import { Button, type ButtonProps } from '@/components/ui/Button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import './app-actions.css';
import { ignoreAppVersionMutation, startAppMutation, unignoreAppVersionMutation } from '@/api-client/@tanstack/react-query.gen';
import type { AppDetails, AppInfo, AppMetadata } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { getAppJob } from '@/api-client/sdk.gen';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useQuery, useMutation } from '@tanstack/react-query';
import clsx from 'clsx';
import { InstallDialog } from '../../components/dialogs/install-dialog/install-dialog';
import { ResetDialog } from '../../components/dialogs/reset-dialog/reset-dialog';
import { AppLifecycleDialog } from '../../components/dialogs/app-lifecycle-dialog';
import { UninstallDialog } from '../../components/dialogs/uninstall-dialog/uninstall-dialog';
import { UpdateSettingsDialog } from '../../components/dialogs/update-settings-dialog/update-settings-dialog';
import { TemplateSyncDialog } from '../../components/template-sync-dialog/template-sync-dialog';
import { useAppStatus } from '../../helpers/use-app-status';
import { appDestinations } from '@/desktop/app-destinations';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { privateAppAccessMessage } from '@/desktop/platform-access';
import { PrivateAppLaunchNotice } from '@/desktop/tailscale-access';
import { AppClientConnection } from '../../components/app-client-connection/app-client-connection';
import { appMutationInvalidation } from '@/desktop/app-event-cache';
import { primaryAppAddress } from '@/desktop/app-opening';
import { DropdownMenuChevron, DropdownMenuSeparator } from '@/components/ui/DropdownMenu/DropdownMenu';
import { useLocation, useNavigate } from 'react-router';
import { useAppLauncher } from '@/desktop/app-launcher';
import { useStorePreview } from '../../pages/store-preview-context';
import { catalogueInstallAllowed } from '../../helpers/catalogue-compatibility';
import { AppSettingsEditor } from '../../components/dialogs/update-settings-dialog/app-settings-editor';
import { AppUpdateReview } from '../../components/app-update-review/app-update-review';
import { confirmationPointer, type ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import { captureConfirmationOpener } from '@/components/ui/Dialog/confirmation-morph';

interface IProps {
  app?: AppDetails | null;
  info: AppInfo;
  metadata: AppMetadata;
  localDomain?: string;
  sslPort?: number;
}

interface BtnProps extends ButtonProps {
  IconComponent?: typeof IconDownload;
}

const ActionButton: React.FC<BtnProps> = (props) => {
  const { IconComponent, loading, title, className, ...rest } = props;

  const testId = loading ? 'action-button-loading' : undefined;

  return (
    <Button data-testid={testId} loading={loading} {...rest} className={clsx('action-button', className)}>
      {title}
      {IconComponent && <IconComponent className="ms-1" size={14} />}
    </Button>
  );
};

export const AppActions = ({ app, info, localDomain, metadata, sslPort }: IProps) => {
  const openApp = useAppLauncher();
  const access = usePlatformAccess();
  const installDisclosure = useDisclosure();
  const stopDisclosure = useDisclosure();
  const [cancelRequest, setCancelRequest] = useState<string>();
  const visible = useWindowVisible();
  const download = useQuery({
    queryKey: ['install-download', info.urn],
    enabled: visible && app?.status === 'installing',
    queryFn: async ({ signal }) => {
      const { job } = (await getAppJob({ path: { urn: info.urn }, signal, throwOnError: true })).data;
      return job?.command === 'install' && job.appUrn === info.urn && job.cancellable ? job.requestId : null;
    },
    gcTime: 0,
    refetchInterval: 1000,
    retry: false,
  });
  const restartDisclosure = useDisclosure();
  const updateSettingsDisclosure = useDisclosure();
  const updateReview = useDisclosure();
  const uninstallDisclosure = useDisclosure();
  const resetAppDisclosure = useDisclosure();
  const syncTemplateDisclosure = useDisclosure();
  const stopAnchor = useRef<HTMLButtonElement>(null);
  const moreAnchor = useRef<HTMLButtonElement>(null);
  const updateAnchor = useRef<HTMLElement | null>(null);
  const stopReviewAnchor = useRef<HTMLButtonElement | null>(null);
  const [confirmationPoint, setConfirmationPoint] = useState<ConfirmationPoint>();
  const confirmationMenuItem = useRef<HTMLElement | null>(null);
  const confirmingMenuAction =
    !!cancelRequest ||
    updateReview.isOpen ||
    restartDisclosure.isOpen ||
    uninstallDisclosure.isOpen ||
    resetAppDisclosure.isOpen ||
    (stopDisclosure.isOpen && stopReviewAnchor.current === moreAnchor.current);

  const { t } = useTranslation();
  const { setOptimisticStatus } = useAppStatus();
  const location = useLocation();
  const navigate = useNavigate();
  const preview = useStorePreview();
  const openingInlineSettings = useRef(false);
  const openSettings = () => {
    if (preview?.openPanel && preview.closePanel) {
      openingInlineSettings.current = true;
      preview.openPanel(
        `${info.name} settings`,
        <AppSettingsEditor key={info.urn} info={info} config={app?.config ?? {}} onSaved={preview.closePanel} />,
      );
    } else updateSettingsDisclosure.open();
  };

  const destinations = appDestinations(
    { app, info, metadata },
    { localDomain, sslPort },
    typeof window !== 'undefined' ? window.location.hostname : '',
    access,
  );
  const preferredAddress = primaryAppAddress(destinations, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
  const privateAccessUnavailable = access.restricted && app?.status === 'running' && !info.no_gui && !preferredAddress;
  const versionIsIgnored = app?.ignoredVersion === metadata.latestVersion;
  const updateAvailable = Number(app?.version ?? 0) < Number(metadata?.latestVersion || 0);
  const updatePath = `${location.pathname.startsWith('/app-store/') ? '/app-store' : '/apps'}/${encodeURIComponent(info.urn.split(':')[1] ?? '')}/${encodeURIComponent(info.id)}/update`;

  const startMutation = useMutation({
    ...startAppMutation(),
    meta: { invalidates: appMutationInvalidation(info.urn, true) },
    onError: (e: TranslatableError) => {
      toast.error(t(e.message, e.intlParams));
    },
    onMutate: () => {
      setOptimisticStatus('starting', info.urn);
    },
  });

  const ignoreVersionMutation = useMutation({
    ...ignoreAppVersionMutation(),
    meta: { invalidates: appMutationInvalidation(info.urn) },
    onSuccess: () => {
      toast.success(t('APP_ACTION_IGNORE_VERSION_SUCCESS'));
    },
    onError: (e: Error) => {
      toast.error(e.message);
    },
  });

  const unignoreVersionMutation = useMutation({
    ...unignoreAppVersionMutation(),
    meta: { invalidates: appMutationInvalidation(info.urn) },
    onSuccess: () => {
      toast.success(t('APP_ACTION_UNIGNORE_VERSION_SUCCESS'));
    },
    onError: (e: Error) => {
      toast.error(e.message);
    },
  });

  const StartButton = (
    <ActionButton
      key="start"
      IconComponent={IconPlayerPlay}
      onClick={() => startMutation.mutate({ path: { urn: info.urn } })}
      title={t('APP_ACTION_START')}
      intent="success"
    />
  );
  const LoadingButton = <ActionButton key="loading" loading intent="success" title={t('APP_ACTION_LOADING')} />;

  const RemoveListItem = (
    <DropdownMenuItem
      onClick={(event) => {
        confirmationMenuItem.current = event.currentTarget;
      }}
      onSelect={(event) => {
        event.preventDefault();
        uninstallDisclosure.open();
      }}
      key="remove"
      className="app-uninstall-item"
    >
      <IconTrash className="me-2" size={16} />
      {t('APP_ACTION_REMOVE')}
    </DropdownMenuItem>
  );
  const SettingsListItem = (
    <DropdownMenuItem onClick={openSettings} key="settings">
      <IconSettings className="me-2" size={16} />
      {t('APP_ACTION_SETTINGS')}
    </DropdownMenuItem>
  );
  const RestartListItem = (
    <DropdownMenuItem
      onClick={(event) => {
        confirmationMenuItem.current = event.currentTarget;
        setConfirmationPoint(confirmationPointer(event, moreAnchor.current));
      }}
      onSelect={(event) => {
        event.preventDefault();
        restartDisclosure.open();
      }}
      key="restart"
      className="configChanged"
    >
      <IconRotateClockwise className="me-2" size={16} />
      {t('APP_ACTION_RESTART')}
      {app?.pendingRestart && (
        <div>
          <span className="ms-2 badge bg-red" aria-hidden="true" />
          <span className="visually-hidden">{t('MY_APPS_PENDING_RESTART')}</span>
        </div>
      )}
    </DropdownMenuItem>
  );
  const UpdateListItem = (
    <DropdownMenuItem
      onClick={(event) => {
        updateAnchor.current = event.currentTarget;
        captureConfirmationOpener(event.currentTarget);
      }}
      onSelect={(event) => {
        event.preventDefault();
        updateReview.open();
      }}
      aria-haspopup="dialog"
      aria-expanded={updateReview.isOpen}
      key="update"
      className="updateAvailable"
    >
      <IconDownload className="me-2" size={16} />
      <div>
        {t('APP_ACTION_UPDATE')}
        <span className="ms-2 badge bg-red" />
      </div>
    </DropdownMenuItem>
  );
  const IgnoreVersionListItem = (
    <DropdownMenuItem
      onClick={() => ignoreVersionMutation.mutate({ path: { urn: info.urn } })}
      key="ignore-version"
      disabled={ignoreVersionMutation.isPending}
    >
      <IconBan className="me-2" size={16} />
      {t('APP_ACTION_IGNORE_VERSION')}
    </DropdownMenuItem>
  );
  const UnignoreVersionListItem = (
    <DropdownMenuItem
      onClick={() => unignoreVersionMutation.mutate({ path: { urn: info.urn } })}
      key="unignore-version"
      disabled={unignoreVersionMutation.isPending}
    >
      <IconCircleCheck className="me-2" size={16} />
      {t('APP_ACTION_UNIGNORE_VERSION')}
    </DropdownMenuItem>
  );
  const CancelListItem = (
    <DropdownMenuItem
      onClick={(event) => {
        stopReviewAnchor.current = moreAnchor.current;
        confirmationMenuItem.current = event.currentTarget;
        setConfirmationPoint(confirmationPointer(event, stopReviewAnchor.current));
      }}
      onSelect={(event) => {
        event.preventDefault();
        if (download.data) setCancelRequest(download.data);
      }}
      key="cancel"
    >
      <IconPlayerPause className="me-2" size={16} />
      Stop download
    </DropdownMenuItem>
  );
  const ResetListItem = (
    <DropdownMenuItem
      onClick={(event) => {
        confirmationMenuItem.current = event.currentTarget;
        captureConfirmationOpener(event.currentTarget);
      }}
      onSelect={(event) => {
        event.preventDefault();
        resetAppDisclosure.open();
      }}
      key="reset"
      className="text-danger"
    >
      <IconEraser className="me-2" size={16} />
      {t('APP_INSTALL_FORM_RESET')}
    </DropdownMenuItem>
  );

  const storeId = info.urn.split(':')[1];
  const isCustomApp = storeId === '_user';
  const editPath = isCustomApp ? `/apps/${info.id}/edit` : `/apps/${storeId}/${info.id}/edit`;

  const EditConfigListItem = (
    <DropdownMenuItem onClick={() => navigate(editPath)} key="edit-config" disabled={app?.status !== 'stopped' && app?.status !== 'missing'}>
      <IconEdit className="me-2" size={16} />
      {t('APP_EDIT_CONFIG')}
    </DropdownMenuItem>
  );

  const SyncTemplateListItem = (
    <DropdownMenuItem onClick={syncTemplateDisclosure.open} disabled={syncTemplateDisclosure.isOpen} key="sync-template">
      <IconRefresh className="me-2" size={16} />
      {t('APP_SYNC_WITH_TEMPLATE')}
    </DropdownMenuItem>
  );

  const StopButton = (
    <ActionButton
      key="stop"
      ref={stopAnchor}
      IconComponent={IconPlayerPause}
      aria-haspopup="dialog"
      aria-expanded={stopDisclosure.isOpen}
      onClick={(event) => {
        stopReviewAnchor.current = stopAnchor.current;
        confirmationMenuItem.current = null;
        setConfirmationPoint(confirmationPointer(event, stopReviewAnchor.current));
        stopDisclosure.open();
      }}
      title={t('APP_ACTION_STOP')}
      intent="default"
    />
  );
  const InstallButton = (
    <ActionButton
      key="install"
      disabled={!catalogueInstallAllowed(info)}
      onClick={installDisclosure.open}
      title={t('APP_ACTION_INSTALL')}
      intent="success"
    />
  );

  const OpenButton = (
    <div className="app-launch-actions" data-split={destinations.length > 1 || undefined} key="open">
      <Button
        className="action-button app-launch-button"
        disabled={!preferredAddress}
        onClick={() => preferredAddress && handleOpen(preferredAddress)}
      >
        {t('APP_ACTION_OPEN')}
      </Button>
      {destinations.length > 1 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button className="action-button app-address-button" aria-label={`Choose address for ${info.name}`}>
              <DropdownMenuChevron />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuGroup>
              {destinations.map(({ label, url }) => (
                <DropdownMenuItem key={url} onClick={() => handleOpen(url)}>
                  {url.startsWith('https:') ? (
                    <IconLock className="me-2" size={16} aria-hidden="true" />
                  ) : (
                    <IconLockOpen className="me-2" size={16} aria-hidden="true" />
                  )}
                  <span>
                    {label}: {new URL(url).host}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );

  const buttons: React.JSX.Element[] = [];
  const listItems: React.JSX.Element[] = [];
  const listItemsAdvanced: React.JSX.Element[] = [];
  const listItemsDestructive: React.JSX.Element[] = [];

  switch (app?.status ?? 'missing') {
    case 'stopped':
      buttons.push(StartButton);
      listItems.push(SettingsListItem);
      listItemsAdvanced.push(EditConfigListItem);
      if (app && (app.templateUrn || !isCustomApp)) {
        listItemsAdvanced.push(SyncTemplateListItem);
      }
      listItemsDestructive.push(ResetListItem);
      listItemsDestructive.push(RemoveListItem);
      if (updateAvailable && !versionIsIgnored) {
        listItems.push(UpdateListItem);
        listItems.push(IgnoreVersionListItem);
      } else if (versionIsIgnored) {
        listItems.push(UnignoreVersionListItem);
      }
      break;
    case 'running':
      buttons.push(StopButton);
      listItems.push(SettingsListItem);
      listItems.push(RestartListItem);
      listItemsAdvanced.push(EditConfigListItem);
      if (app && (app.templateUrn || !isCustomApp)) {
        listItemsAdvanced.push(SyncTemplateListItem);
      }
      listItemsDestructive.push(ResetListItem);
      listItemsDestructive.push(RemoveListItem);

      if (access.restricted && (info.no_gui || access.tcpEndpoints?.has(info.urn) || access.udpEndpoints?.has(info.urn))) {
        buttons.unshift(<AppClientConnection key="private" urn={info.urn} name={info.name} className="action-button app-launch-button" />);
      }
      if (destinations.length > 0) buttons.unshift(OpenButton);

      if (updateAvailable && !versionIsIgnored) {
        listItems.push(UpdateListItem);
        listItems.push(IgnoreVersionListItem);
      } else if (versionIsIgnored) {
        listItems.push(UnignoreVersionListItem);
      }
      break;
    case 'installing':
    case 'uninstalling':
    case 'starting':
    case 'stopping':
    case 'restarting':
    case 'updating':
    case 'resetting':
    case 'backing_up':
    case 'restoring':
      buttons.push(LoadingButton);
      if (app?.status === 'installing' && download.isSuccess && download.data) listItems.push(CancelListItem);
      break;
    case 'missing':
      buttons.push(InstallButton);
      if (info.urn.split(':')[1] === '_user') {
        listItemsDestructive.push(RemoveListItem);
      }
      break;
    default:
      break;
  }

  const menuGroups = [listItems, listItemsAdvanced, listItemsDestructive].filter((items) => items.length > 0);

  function handleOpen(url: string) {
    if (!openApp({ urn: info.urn, name: info.name, categories: info.categories, preferredUrl: url }) && !access.restricted)
      window.open(url, '_blank', 'noopener,noreferrer');
  }

  return (
    <>
      <InstallDialog isOpen={installDisclosure.isOpen} onClose={installDisclosure.close} info={info} />
      {cancelRequest && (
        <AppLifecycleDialog
          action="cancel-download"
          requestId={cancelRequest}
          anchor={stopReviewAnchor}
          point={confirmationPoint}
          menuItem={confirmationMenuItem}
          isOpen
          onClose={() => setCancelRequest(undefined)}
          info={info}
        />
      )}
      <AppLifecycleDialog
        action="stop"
        anchor={stopReviewAnchor}
        point={confirmationPoint}
        menuItem={confirmationMenuItem}
        isOpen={stopDisclosure.isOpen}
        onClose={stopDisclosure.close}
        info={info}
      />
      <AppLifecycleDialog
        action="restart"
        anchor={moreAnchor}
        point={confirmationPoint}
        menuItem={confirmationMenuItem}
        isOpen={restartDisclosure.isOpen}
        onClose={restartDisclosure.close}
        info={info}
      />
      <AppUpdateReview
        key={info.urn}
        anchor={updateAnchor}
        open={updateReview.isOpen}
        onClose={updateReview.close}
        urn={info.urn}
        appName={info.name}
        currentVersion={info.version}
        nextVersion={metadata.latestDockerVersion || String(metadata.latestVersion)}
        reviewPath={updatePath}
        returnPath={location.pathname + location.search}
        busy={app?.status !== 'running' && app?.status !== 'stopped'}
      />
      <UninstallDialog
        anchor={moreAnchor}
        menuItem={confirmationMenuItem}
        isOpen={uninstallDisclosure.isOpen}
        onClose={uninstallDisclosure.close}
        info={info}
      />
      <ResetDialog
        anchor={moreAnchor}
        menuItem={confirmationMenuItem}
        isOpen={resetAppDisclosure.isOpen}
        onClose={resetAppDisclosure.close}
        info={info}
      />
      <UpdateSettingsDialog
        isOpen={updateSettingsDisclosure.isOpen}
        onClose={updateSettingsDisclosure.close}
        info={info}
        config={app?.config ?? {}}
      />
      <TemplateSyncDialog
        key={info.urn}
        anchor={moreAnchor}
        appUrn={info.urn}
        isOpen={syncTemplateDisclosure.isOpen}
        onClose={syncTemplateDisclosure.close}
      />
      <fieldset className="app-actions" aria-label="Application actions" tabIndex={-1} data-dialog-focus-fallback>
        <div className="app-actions-primary">
          {buttons.map((button) => {
            return createElement(button.type, {
              ...button.props,
              key: button.key,
            });
          })}
        </div>
        {menuGroups.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button ref={moreAnchor} name="more" className="more-button" aria-label="More application actions">
                <IconDots size={14} />
                {((updateAvailable && !versionIsIgnored) || app?.pendingRestart) && <span className="app-action-notice" aria-hidden="true" />}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              inert={confirmingMenuAction}
              onInteractOutside={(event) => {
                if (confirmingMenuAction) event.preventDefault();
              }}
              onCloseAutoFocus={(event) => {
                if (!openingInlineSettings.current) return;
                openingInlineSettings.current = false;
                event.preventDefault();
                requestAnimationFrame(() => document.querySelector<HTMLElement>('.app-settings-preview > h2')?.focus({ preventScroll: true }));
              }}
            >
              {menuGroups.map((items, index) => (
                <Fragment key={items[0]?.key}>
                  {index > 0 && <DropdownMenuSeparator />}
                  <DropdownMenuGroup>{items}</DropdownMenuGroup>
                </Fragment>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </fieldset>
      {privateAccessUnavailable ? (
        <PrivateAppLaunchNotice message={privateAppAccessMessage(access.apps?.get(info.urn), access.appsPending, access.appsFailed, access.status)} />
      ) : null}
    </>
  );
};
