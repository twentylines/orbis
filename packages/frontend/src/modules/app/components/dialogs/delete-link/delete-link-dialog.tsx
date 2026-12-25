import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { linksChanged } from '@/desktop/app-event-cache';
import { deleteLinkMutation } from '@/api-client/@tanstack/react-query.gen';
import { ConfirmDialog } from '../confirm-dialog';
import { useMutation } from '@tanstack/react-query';
import type React from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

type DeleteLinkDialogProps = {
  isOpen: boolean;
  onClose: () => void;
  linkId: number;
  linkTitle: string;
};

export const DeleteLinkDialog: React.FC<DeleteLinkDialogProps> = ({ isOpen, onClose, linkTitle, linkId }) => {
  const { t } = useTranslation();
  const showError = useErrorToast();

  const deleteLink = useMutation({
    meta: { invalidates: linksChanged },
    ...deleteLinkMutation(),
    onError: showError,
    onSuccess: () => {
      onClose();
      toast.success(t('LINKS_DELETE_SUCCESS'));
    },
  });

  return (
    <ConfirmDialog
      size="sm"
      title={
        <>
          {t('LINKS_DELETE_TITLE')} {linkTitle}?
        </>
      }
      submitLabel={t('LINKS_DELETE_SUBMIT')}
      intent="danger"
      busy={deleteLink.isPending}
      isOpen={isOpen}
      onClose={onClose}
      onConfirm={() => deleteLink.mutate({ path: { id: linkId } })}
    >
      <div className="text-muted">{t('LINKS_DELETE_SUBTITLE')}</div>
    </ConfirmDialog>
  );
};
