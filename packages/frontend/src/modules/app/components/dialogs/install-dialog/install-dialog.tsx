import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { installationInvalidation } from '@/desktop/app-event-cache';
import { installAppMutation } from '@/api-client/@tanstack/react-query.gen';
import { Alert, AlertDescription, AlertHeading, AlertIcon } from '@/components/ui/Alert/Alert';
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
import { type FormValues, InstallForm } from '../../install-form/install-form';
import { useOptionalCluster } from '@/desktop/cluster';
import { ClusterInstallDialog } from '@/desktop/cluster-install';
import { useAppContext } from '@/context/app-context';
import { catalogueInstallAllowed } from '../../../helpers/catalogue-compatibility';

import { storeLabel } from '../../app-source/app-source';
import { useReviewedStore } from '@/modules/app/helpers/use-reviewed-store';
import { InstallPopup } from './install-popup';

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
    const app = props.preview ?? info;
    return app ? (
      <ClusterInstallDialog
        key={app.urn}
        urn={app.urn}
        sources={props.preview?.sources}
        serverId={cluster.data.localId}
        name={app.name}
        initialValues={initialValues}
        anchor={props.anchor}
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
        compact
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

  return (
    <InstallPopup
      name={info?.name ?? preview?.name ?? ''}
      about={info && `${t('APP_DETAILS_VERSION')} ${info.version}${from ? ` from ${from}` : ''}`}
      anchor={anchor}
      formId={formId}
      isOpen={isOpen}
      onClose={() => void close()}
      waiting={!info || checking}
      busy={busy}
      step="form"
    >
      {content}
    </InstallPopup>
  );
};
