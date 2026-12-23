import { appMutationInvalidation } from '@/desktop/app-event-cache';
import { cancelAppJob, stopApp, restartApp } from '@/api-client';
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import type { ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import { useAppStatus } from '@/modules/app/helpers/use-app-status';
import type { AppInfo } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { useMutation } from '@tanstack/react-query';
import type React from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

type Props = ({ action: 'stop' | 'restart'; requestId?: never } | { action: 'cancel-download'; requestId: string }) & {
  anchor: React.RefObject<HTMLElement | null>;
  point?: ConfirmationPoint;
  menuItem?: React.RefObject<HTMLElement | null>;
  info: AppInfo;
  isOpen: boolean;
  onClose: () => void;
};

export const AppLifecycleDialog = ({ action, requestId, anchor, point, menuItem, info, isOpen, onClose }: Props) => {
  const { t } = useTranslation();
  const { setOptimisticStatus } = useAppStatus();

  const stopping = action === 'stop';
  const mutation = useMutation({
    meta: { invalidates: appMutationInvalidation(info.urn, true) },
    mutationFn: async () => {
      if (action === 'cancel-download') {
        await cancelAppJob({ path: { urn: info.urn, requestId }, throwOnError: true });
        return;
      }
      await (stopping ? stopApp : restartApp)({ path: { urn: info.urn }, throwOnError: true });
    },
    onError: (error: TranslatableError) => {
      toast.error(action === 'cancel-download' ? 'Could not stop the download. Check Task centre.' : t(error.message, error.intlParams));
    },
    onMutate: () => {
      if (action !== 'cancel-download') setOptimisticStatus(stopping ? 'stopping' : 'restarting', info.urn);
      onClose();
    },
  });

  return (
    <Dialog modal={false} open={isOpen} onOpenChange={onClose}>
      <AnchoredDialogContent
        action
        anchor={anchor}
        point={point}
        menuItem={menuItem}
        size="sm"
        data-action-tint="warning"
        aria-describedby={undefined}
      >
        <DialogHeader>
          <DialogTitle>
            {action === 'cancel-download' ? 'Stop download?' : t(stopping ? 'APP_STOP_FORM_TITLE' : 'APP_RESTART_FORM_TITLE', { name: info.name })}
          </DialogTitle>
        </DialogHeader>
        <ActionConfirmationChoices
          cancelLabel={t('CANCEL')}
          confirmLabel={action === 'cancel-download' ? 'Stop download' : t(stopping ? 'APP_STOP_FORM_SUBMIT' : 'APP_RESTART_FORM_SUBMIT')}
          onCancel={onClose}
          onConfirm={() => mutation.mutate()}
        />
      </AnchoredDialogContent>
    </Dialog>
  );
};
