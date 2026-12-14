import { appDetailsChanged } from '@/desktop/app-event-cache';
import { resetAppMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useAppStatus } from '@/modules/app/helpers/use-app-status';
import type { AppInfo } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { useMutation } from '@tanstack/react-query';
import type React from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

interface IProps {
  anchor: React.RefObject<HTMLElement | null>;
  menuItem: React.RefObject<HTMLElement | null>;
  info: AppInfo;
  isOpen: boolean;
  onClose: () => void;
}
export const ResetDialog: React.FC<IProps> = ({ anchor, menuItem, info, isOpen, onClose }) => {
  const { t } = useTranslation();
  const { setOptimisticStatus } = useAppStatus();

  const resetMutation = useMutation({
    meta: { invalidates: appDetailsChanged(info.urn) },
    ...resetAppMutation(),
    onError: (e: TranslatableError) => {
      toast.error(t(e.message, e.intlParams));
    },
    onMutate: () => {
      setOptimisticStatus('resetting', info.urn);
      onClose();
    },
  });

  return (
    <Dialog modal={false} open={isOpen} onOpenChange={onClose}>
      <AnchoredDialogContent expand anchor={anchor} menuItem={menuItem} hideClose type="danger" size="sm">
        <DialogHeader>
          <DialogTitle>{t('APP_RESET_FORM_TITLE', { name: info.name })}</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          {t('APP_RESET_FORM_SUBTITLE')} {t('APP_RESET_FORM_WARNING')}
        </DialogDescription>
        <DialogFooter>
          <Button type="button" data-confirmation-cancel variant="outline" onClick={onClose}>
            {t('CANCEL')}
          </Button>
          <Button loading={resetMutation.isPending} onClick={() => resetMutation.mutate({ path: { urn: info.urn } })} intent="danger">
            {t('APP_RESET_FORM_SUBMIT')}
          </Button>
        </DialogFooter>
      </AnchoredDialogContent>
    </Dialog>
  );
};
