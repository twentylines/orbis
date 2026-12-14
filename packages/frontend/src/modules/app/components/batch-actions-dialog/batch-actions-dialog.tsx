import { batchLifecycleChanged } from '@/desktop/app-event-cache';
import { restartAllAppsMutation, startAllAppsMutation, stopAllAppsMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import type { TranslatableError } from '@/types/error.types';
import { IconPlayerPause, IconPlayerPlay, IconRotateClockwise } from '@tabler/icons-react';
import { useMutation } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

const actions = {
  START: { mutation: startAllAppsMutation, Icon: IconPlayerPlay },
  STOP: { mutation: stopAllAppsMutation, Icon: IconPlayerPause },
  RESTART: { mutation: restartAllAppsMutation, Icon: IconRotateClockwise },
};

function BatchActionButton({ action }: { action: keyof typeof actions }) {
  const { t } = useTranslation();
  const dialog = useDisclosure();
  const { mutation, Icon } = actions[action];
  const label = t(`MY_APPS_${action}_ALL_FORM_SUBMIT`);
  const request = useMutation({
    ...mutation(),
    meta: { invalidates: batchLifecycleChanged },
    onMutate: dialog.close,
    onSuccess: () => {
      toast.loading(t(`MY_APPS_${action}_ALL_IN_PROGRESS`), { duration: 3000 });
    },
    onError: (error: TranslatableError) => {
      toast.error(t(error.message, error.intlParams));
    },
  });

  return (
    <>
      <Dialog open={dialog.isOpen} onOpenChange={dialog.close}>
        <DialogContent size="sm" data-action-tint={action === 'START' ? 'success' : 'warning'}>
          <DialogHeader>
            <DialogTitle>{t(`MY_APPS_${action}_ALL_FORM_TITLE`)}</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            <div className="text-muted" style={{ whiteSpace: 'pre-line' }}>
              {t(`MY_APPS_${action}_ALL_FORM_SUBTITLE`)}
            </div>
          </DialogDescription>
          <DialogFooter>
            <Button onClick={() => request.mutate({})} intent="success">
              {label}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Button size="icon" intent="default" disabled={request.isPending} onClick={dialog.open} className="batch-action-desktop-button gap-2">
        <Icon size={18} aria-hidden="true" />
        {label}
      </Button>
    </>
  );
}

export const StartAllButton = () => <BatchActionButton action="START" />;
export const StopAllButton = () => <BatchActionButton action="STOP" />;
export const RestartAllButton = () => <BatchActionButton action="RESTART" />;
