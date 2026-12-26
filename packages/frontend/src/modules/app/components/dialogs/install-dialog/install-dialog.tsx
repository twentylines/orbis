import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { installationInvalidation } from '@/desktop/app-event-cache';
import { installAppMutation } from '@/api-client/@tanstack/react-query.gen';
import { Alert, AlertDescription, AlertHeading, AlertIcon } from '@/components/ui/Alert/Alert';
import { Dialog, DialogContent, DialogDescription, DialogSection, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { ScrollArea } from '@/components/ui/ScrollArea/ScrollArea';
import { useAppStatus } from '@/modules/app/helpers/use-app-status';
import type { AppInfo, AppInfoSimple } from '@/types/app.types';
import { IconAlertCircle } from '@tabler/icons-react';
import { useMutation } from '@tanstack/react-query';
import type React from 'react';
import { useId, useState } from 'react';
import { confirmDiscard } from '@/desktop/confirmation';
import { useUnsavedWork } from '@/desktop/page-frame';
import toast from 'react-hot-toast';
import { Trans, useTranslation } from 'react-i18next';
import { InstallFormButtons } from '../../install-form-buttons/install-form-buttons';
import { type FormValues, InstallForm } from '../../install-form/install-form';
import { useOptionalCluster } from '@/desktop/cluster';
import { ClusterInstallDialog } from '@/desktop/cluster-install';
import { useAppContext } from '@/context/app-context';
import { catalogueInstallAllowed } from '../../../helpers/catalogue-compatibility';

import { storeLabel } from '../../app-source/app-source';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { useReviewedStore } from '@/modules/app/helpers/use-reviewed-store';
import '../../app-form-confirm.css';

export type InstallDialogProps = {
  isOpen: boolean;
  checking?: boolean;
  onClose: () => void;
  initialValues?: Record<string, unknown>;
  /** Only an app whose files are missing may be installed over its saved entry. */
  requireNew?: boolean;
  /** The store repository that this dialog shows, as the server named it. */
  repository?: string;
} & (
  | { info: AppInfo; anchor?: never; preview?: never }
  | { info?: AppInfo; anchor: React.RefObject<HTMLButtonElement | null>; preview: AppInfoSimple }
);

export const InstallDialog: React.FC<InstallDialogProps> = (props) => {
  const { info, isOpen, onClose, initialValues } = props;
  const cluster = useOptionalCluster();
  const { user } = useAppContext();
  if (user.operator && cluster?.data?.role === 'admin' && cluster.data.servers.length > 1) {
    return info ? (
      <ClusterInstallDialog
        urn={info.urn}
        serverId={cluster.data.localId}
        name={info.name}
        initialValues={initialValues}
        isOpen={isOpen}
        onClose={onClose}
      />
    ) : null;
  }
  return <LocalInstallDialog {...props} />;
};

const LocalInstallDialog: React.FC<InstallDialogProps> = ({
  info,
  preview,
  anchor,
  isOpen,
  onClose,
  checking,
  initialValues,
  requireNew = true,
  repository,
}) => {
  const urn = preview ? preview.urn : info.urn;
  useReviewedStore(isOpen ? urn : undefined, repository, onClose);
  const from = storeLabel(preview?.sources?.find((source) => source.urn === urn)?.store);
  const { t } = useTranslation();
  const showError = useErrorToast();
  const { setOptimisticStatus } = useAppStatus();
  const formId = useId();
  const installMutation = useMutation({
    meta: { invalidates: installationInvalidation(urn) },
    ...installAppMutation(),
    onError: showError,
    onSuccess: () => {
      setOptimisticStatus('installing', urn);
      onClose();
    },
  });

  const [edited, setEdited] = useState(false);
  const busy = installMutation.isPending;
  useUnsavedWork(isOpen && edited && !busy);
  const close = async () => {
    if (busy) return;
    if (!edited || (await confirmDiscard('Your installation options will be lost.'))) onClose();
  };

  const normalizeFormValues = (values: FormValues) => {
    return {
      ...values,
      port: values.port ? Number(values.port) : undefined,
      localSubdomain: values.localSubdomain || undefined,
      maxBackups: values.maxBackups !== undefined && Number.isNaN(values.maxBackups) ? undefined : values.maxBackups,
    };
  };

  const submit = (data: FormValues) => {
    if (checking) return;
    if (!info || !isOpen || installMutation.isPending) return;
    if (!catalogueInstallAllowed(info)) {
      toast.error('This app is unavailable for installation.');
      return;
    }
    installMutation.mutate({ path: { urn }, body: normalizeFormValues(data), query: { requireNew, repository } });
  };
  const content = info && (
    <>
      {info.force_pull && (
        <Alert variant="warning">
          <AlertIcon>
            <IconAlertCircle stroke={2} />
          </AlertIcon>
          <div>
            <AlertHeading>{t('WARNING')}</AlertHeading>
            <AlertDescription>
              <Trans i18nKey={'APP_INSTALL_FORM_FORCE_PULL_WARNING'} values={{ tag: info.version }} components={{ code: <code /> }} />
            </AlertDescription>
          </div>
        </Alert>
      )}
      <InstallForm
        onDirtyChange={setEdited}
        onSubmit={submit}
        formFields={info.form_fields}
        info={info}
        formId={formId}
        initialValues={initialValues}
        loading={installMutation.isPending}
      />
    </>
  );

  if (anchor) {
    return (
      <Dialog
        open={isOpen}
        onOpenChange={(next) => {
          if (!next) void close();
        }}
      >
        <AnchoredDialogContent
          kind="dialog"
          topLayer={false}
          action
          alignChoices
          size="md"
          anchor={anchor}
          closeDisabled={busy}
          data-dialog="install"
          className="app-form-confirm store-install-confirm"
        >
          <DialogHeader>
            <DialogTitle>{t('APP_INSTALL_FORM_TITLE', { name: info?.name ?? preview.name })}</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            {info ? (
              `${t('APP_DETAILS_VERSION')} ${info.version}${from ? ` from ${from}` : ''}`
            ) : (
              <span className="orbis-skeleton install-version-placeholder" />
            )}
          </DialogDescription>
          <ActionConfirmationChoices
            cancelLabel={t('APP_ACTION_CANCEL')}
            confirmLabel={t('APP_INSTALL_FORM_SUBMIT_INSTALL')}
            pending={!info || checking || busy}
            cancelDisabled={busy}
            onCancel={close}
            onConfirm={() => {
              const element = document.getElementById(formId);
              if (info && !checking && !busy && element instanceof HTMLFormElement) element.requestSubmit();
            }}
          />
          <DialogSection className="app-form-fields store-install-fields" aria-busy={!info}>
            {content ?? (
              <div className="install-options-placeholder" aria-hidden="true">
                <span className="orbis-skeleton" />
                <span className="orbis-skeleton" />
                <span className="orbis-skeleton" />
                <span className="orbis-skeleton" />
                <span className="orbis-skeleton" />
              </div>
            )}
          </DialogSection>
        </AnchoredDialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(next) => {
        if (!next) void close();
      }}
    >
      <DialogContent data-dialog="install">
        <DialogHeader>
          <DialogTitle>{t('APP_INSTALL_FORM_TITLE', { name: info.name })}</DialogTitle>
        </DialogHeader>
        <ScrollArea maxheight={500}>
          <DialogDescription>{content}</DialogDescription>
        </ScrollArea>
        <DialogFooter>
          <InstallFormButtons loading={installMutation.isPending} formId={formId} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
