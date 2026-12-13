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
import type { AppBackup, AppInfo, AppStatus } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { useMutation, useSuspenseQuery } from '@tanstack/react-query';
import React from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { BackupDetails } from '../../components/backup-details/backup-details';
import { BackupAppDialog } from '../../components/dialogs/backup-app-dialog/backup-app-dialog';
import { DeleteAppBackupDialog } from '../../components/dialogs/delete-backup-dialog/delete-backup-dialog';
import { RestoreAppDialog } from '../../components/dialogs/restore-app-dialog/restore-app-dialog';
import { UploadBackupDialog } from '../../components/dialogs/upload-backup-dialog/upload-backup-dialog';

type Props = {
  info: AppInfo;
  status: AppStatus;
};

export const AppBackups = ({ info, status }: Props) => {
  const { t } = useTranslation();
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

  const backupApp = useMutation({
    ...backupAppMutation(),
    onMutate: () => {
      backupModalDisclosure.close();
    },
    onError: (e: TranslatableError) => {
      toast.error(t(e.message, e.intlParams));
    },
  });

  const restoreAppBackup = useMutation({
    ...restoreAppBackupMutation(),
    onMutate: () => {
      restoreModalDisclosure.close();
    },
    onError: (e: TranslatableError) => {
      toast.error(t(e.message, e.intlParams));
    },
  });

  const deleteAppBackup = useMutation({
    ...deleteAppBackupMutation(),
    onMutate: () => {
      deleteBackupModalDisclosure.close();
    },
    onError: (e: TranslatableError) => {
      toast.error(t(e.message, e.intlParams));
    },
  });

  const uploadBackup = useMutation({
    ...uploadBackupMutation(),
    onMutate: () => {
      uploadModalDisclosure.close();
    },
    onSuccess: () => {
      toast.success(t('APP_BACKUP_UPLOAD_SUCCESS'));
    },
    onError: () => {
      toast.error(t('APP_BACKUP_UPLOAD_ERROR'));
    },
  });

  const handleUploadConfirm = (file: File) => {
    uploadBackup.mutate({ body: { file }, path: { urn: info.urn } });
  };

  const handleRestoreClick = (backup: AppBackup) => {
    setSelectedBackup(backup);
    restoreModalDisclosure.open();
  };

  const handleDeleteClick = (backup: AppBackup) => {
    setSelectedBackup(backup);
    deleteBackupModalDisclosure.open();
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
      {data.data.length ? (
        <ul className="app-backup-list">
          {data.data.map((backup) => (
            <li className="app-backup-row" key={backup.id}>
              <BackupDetails backup={backup} />
              <div className="app-backup-row-actions">
                <Button size="sm" variant="ghost" onClick={() => handleDownloadClick(backup)} disabled={disableActions}>
                  {t('APP_BACKUP_DOWNLOAD')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => handleRestoreClick(backup)} disabled={disableActions}>
                  {t('APP_RESTORE_SUBMIT')}
                </Button>
                <Button size="sm" intent="danger" variant="ghost" onClick={() => handleDeleteClick(backup)} disabled={disableActions}>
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
      <BackupAppDialog
        info={info}
        isOpen={backupModalDisclosure.isOpen}
        onClose={backupModalDisclosure.close}
        onConfirm={() => backupApp.mutate({ path: { urn: info.urn } })}
      />
      <RestoreAppDialog
        appName={info.name}
        backup={selectedBackup}
        isOpen={restoreModalDisclosure.isOpen}
        onClose={restoreModalDisclosure.close}
        onConfirm={() => selectedBackup && restoreAppBackup.mutate({ path: { urn: info.urn }, body: { filename: selectedBackup.id } })}
      />
      <DeleteAppBackupDialog
        backup={selectedBackup}
        isOpen={deleteBackupModalDisclosure.isOpen}
        onClose={deleteBackupModalDisclosure.close}
        onConfirm={() => selectedBackup && deleteAppBackup.mutate({ path: { urn: info.urn }, body: { filename: selectedBackup.id } })}
      />
      <UploadBackupDialog isOpen={uploadModalDisclosure.isOpen} onClose={uploadModalDisclosure.close} onConfirm={handleUploadConfirm} />
    </div>
  );
};
