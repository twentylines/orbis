import { restartAppMutation } from '@/api-client/@tanstack/react-query.gen';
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
export const RestartDialog: React.FC<IProps> = ({ anchor, point, menuItem, info, isOpen, onClose }) => {
  const { t } = useTranslation();
  const { setOptimisticStatus } = useAppStatus();

  const restartMutation = useMutation({
    ...restartAppMutation(),
    onError: (e: TranslatableError) => {
      toast.error(t(e.message, e.intlParams));
    },
    onMutate: () => {
      setOptimisticStatus('restarting', info.urn);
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
        data-action-tint="warning"
        size="sm"
        aria-describedby={undefined}
      >
        <DialogHeader>
          <DialogTitle>{t('APP_RESTART_FORM_TITLE', { name: info.name })}</DialogTitle>
        </DialogHeader>
        <ActionConfirmationChoices
          cancelLabel={t('CANCEL')}
          confirmLabel={t('APP_RESTART_FORM_SUBMIT')}
          onCancel={onClose}
          onConfirm={() => restartMutation.mutate({ path: { urn: info.urn } })}
        />
      </AnchoredDialogContent>
    </Dialog>
  );
};
