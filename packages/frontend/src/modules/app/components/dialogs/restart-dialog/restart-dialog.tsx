import { restartAppMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useAppStatus } from '@/modules/app/helpers/use-app-status';
import type { AppInfo } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { useMutation } from '@tanstack/react-query';
import type React from 'react';
import { useRef } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

interface IProps {
  anchor?: React.RefObject<HTMLElement | null>;
  info: AppInfo;
  isOpen: boolean;
  onClose: () => void;
}
export const RestartDialog: React.FC<IProps> = ({ anchor, info, isOpen, onClose }) => {
  const { t } = useTranslation();
  const { setOptimisticStatus } = useAppStatus();
  const cancel = useRef<HTMLButtonElement>(null);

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

  const content = (
    <>
      <DialogHeader>
        <DialogTitle>{t('APP_RESTART_FORM_TITLE', { name: info.name })}</DialogTitle>
      </DialogHeader>
      <DialogDescription>
        <span className="text-muted">{`${t('APP_RESTART_FORM_SUBTITLE')}. The app will be briefly unavailable while it restarts.`}</span>
      </DialogDescription>
      <DialogFooter>
        <Button ref={cancel} data-confirmation-cancel intent="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={() => restartMutation.mutate({ path: { urn: info.urn } })} intent="danger">
          {t('APP_RESTART_FORM_SUBMIT')}
        </Button>
      </DialogFooter>
    </>
  );
  return (
    <Dialog modal={!anchor} open={isOpen} onOpenChange={onClose}>
      {anchor ? (
        <AnchoredDialogContent anchor={anchor} data-action-tint="warning" size="sm">
          {content}
        </AnchoredDialogContent>
      ) : (
        <DialogContent
          data-action-tint="warning"
          size="sm"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancel.current?.focus({ preventScroll: true });
          }}
        >
          {content}
        </DialogContent>
      )}
    </Dialog>
  );
};
