import { stopAppMutation } from '@/api-client/@tanstack/react-query.gen';
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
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

interface IProps {
  anchor: React.RefObject<HTMLElement | null>;
  point?: ConfirmationPoint;
  menuItem?: React.RefObject<HTMLElement | null>;
  info: AppInfo;
  isOpen: boolean;
  onClose: () => void;
}

export const StopDialog: React.FC<IProps> = ({ anchor, point, menuItem, info, isOpen, onClose }) => {
  const { t } = useTranslation();
  const { setOptimisticStatus } = useAppStatus();

  const stopMutation = useMutation({
    ...stopAppMutation(),
    onError: (error: TranslatableError) => {
      toast.error(t(error.message, error.intlParams));
    },
    onMutate: () => {
      setOptimisticStatus('stopping', info.urn);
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
          <DialogTitle>{t('APP_STOP_FORM_TITLE', { name: info.name })}</DialogTitle>
        </DialogHeader>
        <ActionConfirmationChoices
          cancelLabel={t('CANCEL')}
          confirmLabel={t('APP_STOP_FORM_SUBMIT')}
          onCancel={onClose}
          onConfirm={() => stopMutation.mutate({ path: { urn: info.urn } })}
        />
      </AnchoredDialogContent>
    </Dialog>
  );
};
