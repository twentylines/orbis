import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { appDetailsChanged } from '@/desktop/app-event-cache';
import {
  backupAppMutation,
  deleteAppBackupMutation,
  getAppBackupsOptions,
  restoreAppBackupMutation,
  uploadBackupMutation,
} from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { TablePagination } from '@/components/ui/TablePagination/TablePagination';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { downloadAppBackup } from '@/modules/system-backups/backup-api';
import { AppMemoryLane } from '@/modules/memory-lane/app-memory-lane';
import type { AppBackup, AppInfo, AppStatus } from '@/types/app.types';
import { IconAlertTriangle } from '@tabler/icons-react';
import { useMutation, useSuspenseQuery } from '@tanstack/react-query';
import React from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { BackupDetails } from '../../components/backup-details/backup-details';
import { ConfirmDialog } from '../../components/dialogs/confirm-dialog';
import { UploadBackupDialog } from '../../components/dialogs/upload-backup-dialog/upload-backup-dialog';

type Props = {
  info: AppInfo;
  status: AppStatus;
};

const SelectedBackup = ({ backup, tone, warning }: { backup: AppBackup | null; tone: string; warning: string }) => (
  <>
    <div className="backup-dialog-warning">
      <IconAlertTriangle className={`icon ${tone}`} aria-hidden="true" />
      <p>{warning}</p>
    </div>
    {backup ? <BackupDetails backup={backup} /> : null}
  </>
);

export const AppBackups = ({ info, status }: Props) => {
  const { t } = useTranslation();
  const showError = useErrorToast();
  const [page, setPage] = React.useState(1);
  const [selectedBackup, setSelectedBackup] = React.useState<AppBackup | null>(null);
  const stopDownload = React.useRef<(() => void) | undefined>(undefined);

  React.useEffect(() => () => stopDownload.current?.(), []);

  const backupModalDisclosure = useDisclosure();
  const restoreModalDisclosure = useDisclosure();
  const deleteBackupModalDisclosure = useDisclosure();
  const uploadModalDisclosure = useDisclosure();

  const { data } = useSuspenseQuery({
    ...getAppBackupsOptions({ path: { urn: info.urn }, query: { page, pageSize: 5 } }),
  });

  const backupMeta = { invalidates: appDetailsChanged(info.urn) };
  const backupApp = useMutation({
    ...backupAppMutation(),
    meta: backupMeta,
    onMutate: backupModalDisclosure.close,
    onError: showError,
  });

  const restoreAppBackup = useMutation({
    ...restoreAppBackupMutation(),
    meta: backupMeta,
    onMutate: restoreModalDisclosure.close,
    onError: showError,
  });

  const deleteAppBackup = useMutation({
    ...deleteAppBackupMutation(),
    meta: backupMeta,
    onMutate: deleteBackupModalDisclosure.close,
    onError: showError,
  });

  const uploadBackup = useMutation({
    ...uploadBackupMutation(),
    meta: backupMeta,
    onMutate: uploadModalDisclosure.close,
    onSuccess: () => {
      toast.success(t('APP_BACKUP_UPLOAD_SUCCESS'));
    },
    onError: () => {
      toast.error(t('APP_BACKUP_UPLOAD_ERROR'));
    },
  });

  const openFor = (backup: AppBackup, disclosure: ReturnType<typeof useDisclosure>) => {
    setSelectedBackup(backup);
    disclosure.open();
  };

  const handleDownloadClick = (backup: AppBackup) => {
    stopDownload.current?.();
    try {
      stopDownload.current = downloadAppBackup(info.urn, backup.id, (message) => toast.error(message));
    } catch {
      toast.error('Choose a valid app backup.');
    }
  };

  const disableActions =
    status === 'missing' ||
    status === 'updating' ||
    status === 'backing_up' ||
    status === 'restoring' ||
    backupApp.isPending ||
    restoreAppBackup.isPending ||
    deleteAppBackup.isPending ||
    uploadBackup.isPending;

  return (
    <div className="card app-backups">
      <div className="card-header d-flex justify-content-between align-items-center">
        <div>
          <h3 className="h3 mb-0">{t('BACKUPS_LIST')}</h3>
        </div>
        <div className="app-backup-actions">
          <Button onClick={uploadModalDisclosure.open} disabled={disableActions}>
            {t('APP_BACKUP_UPLOAD')}
          </Button>
          <Button onClick={backupModalDisclosure.open} disabled={disableActions}>
            {t('BACKUPS_LIST_BACKUP_NOW')}
          </Button>
        </div>
      </div>
      <AppMemoryLane urn={info.urn} />
      {data.data.length ? (
        <ul className="app-backup-list">
          {data.data.map((backup) => (
            <li className="app-backup-row" key={backup.id}>
              <BackupDetails backup={backup} />
              <div className="app-backup-row-actions">
                <Button size="sm" variant="ghost" onClick={() => handleDownloadClick(backup)} disabled={disableActions}>
                  {t('APP_BACKUP_DOWNLOAD')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => openFor(backup, restoreModalDisclosure)} disabled={disableActions}>
                  {t('APP_RESTORE_SUBMIT')}
                </Button>
                <Button
                  size="sm"
                  intent="danger"
                  variant="ghost"
                  onClick={() => openFor(backup, deleteBackupModalDisclosure)}
                  disabled={disableActions}
                >
                  {t('DELETE_BACKUP_MODAL_SUBMIT')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="app-backups-empty">No backups. Create one or upload an existing backup.</p>
      )}
      {data.total > 0 ? (
        <div className="card-footer d-flex justify-content-end">
          <TablePagination
            totalPages={Math.max(1, data.lastPage)}
            currentPage={page}
            onPageChange={(p) => setPage(p)}
            onBack={() => setPage(page - 1)}
            onNext={() => setPage(page + 1)}
          />
        </div>
      ) : null}
      <ConfirmDialog
        size="sm"
        title={t('APP_BACKUP_TITLE', { name: info.name })}
        submitLabel={t('APP_BACKUP_SUBMIT')}
        intent="success"
        isOpen={backupModalDisclosure.isOpen}
        onClose={backupModalDisclosure.close}
        onConfirm={() => backupApp.mutate({ path: { urn: info.urn } })}
      >
        <span className="text-muted">{t('APP_BACKUP_SUBTITLE')}</span>
      </ConfirmDialog>
      <ConfirmDialog
        size="md"
        className="backup-dialog"
        title={t('APP_RESTORE_TITLE', { name: info.name })}
        submitLabel={t('APP_RESTORE_SUBMIT')}
        intent="warning"
        isOpen={restoreModalDisclosure.isOpen}
        onClose={restoreModalDisclosure.close}
        onConfirm={() => selectedBackup && restoreAppBackup.mutate({ path: { urn: info.urn }, body: { filename: selectedBackup.id } })}
      >
        <SelectedBackup backup={selectedBackup} tone="text-warning" warning={t('APP_RESTORE_SUBTITLE')} />
      </ConfirmDialog>
      <ConfirmDialog
        type="danger"
        size="md"
        className="backup-dialog"
        title={t('DELETE_BACKUP_MODAL_TITLE')}
        submitLabel={t('DELETE_BACKUP_MODAL_SUBMIT')}
        intent="danger"
        isOpen={deleteBackupModalDisclosure.isOpen}
        onClose={deleteBackupModalDisclosure.close}
        onConfirm={() => selectedBackup && deleteAppBackup.mutate({ path: { urn: info.urn }, body: { filename: selectedBackup.id } })}
      >
        <SelectedBackup backup={selectedBackup} tone="text-danger" warning={t('DELETE_BACKUP_MODAL_SUBTITLE')} />
      </ConfirmDialog>
      <UploadBackupDialog
        isOpen={uploadModalDisclosure.isOpen}
        onClose={uploadModalDisclosure.close}
        onConfirm={(file) => uploadBackup.mutate({ body: { file }, path: { urn: info.urn } })}
      />
    </div>
  );
};
