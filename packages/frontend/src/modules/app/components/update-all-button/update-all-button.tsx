import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { batchUpdateChanged } from '@/desktop/app-event-cache';
import { updateAllAppsMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { useMutation } from '@tanstack/react-query';
import { useRef, type RefObject } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

type UpdateAll = { anchor: RefObject<HTMLElement | null>; isOpen: boolean; onClose: () => void };

function useUpdateAll(onClose: () => void) {
  const { t } = useTranslation();
  const showError = useErrorToast();
  return useMutation({
    meta: { invalidates: batchUpdateChanged },
    ...updateAllAppsMutation(),
    onMutate: onClose,
    onSuccess: (result) => {
      if (result?.skipped?.length) toast(result.skipped.join('\n'), { duration: 8000 });
      else toast.loading(t('MY_APPS_UPDATE_ALL_IN_PROGRESS'), { duration: 3000 });
    },
    onError: showError,
  });
}

function UpdateAllQuestion({ anchor, isOpen, onClose, updateAll }: UpdateAll & { updateAll: ReturnType<typeof useUpdateAll> }) {
  const { t } = useTranslation();
  return (
    <Dialog
      modal={false}
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AnchoredDialogContent action anchor={anchor}>
        <DialogHeader>
          <DialogTitle>{t('MY_APPS_UPDATE_ALL_FORM_TITLE')}</DialogTitle>
        </DialogHeader>
        <DialogDescription>{t('MY_APPS_UPDATE_ALL_RESTART', { defaultValue: 'Apps may restart during the update.' })}</DialogDescription>
        <ActionConfirmationChoices
          cancelLabel={t('CANCEL')}
          confirmLabel={t('MY_APPS_UPDATE_ALL_FORM_SUBMIT')}
          onCancel={onClose}
          onConfirm={() => updateAll.mutate({})}
          pending={updateAll.isPending}
        />
      </AnchoredDialogContent>
    </Dialog>
  );
}

export function UpdateAllDialog(props: UpdateAll) {
  return <UpdateAllQuestion {...props} updateAll={useUpdateAll(props.onClose)} />;
}

export const UpdateAllButton = () => {
  const { t } = useTranslation();
  const { isOpen, open, close } = useDisclosure();
  const anchor = useRef<HTMLButtonElement>(null);
  const updateAll = useUpdateAll(close);
  return (
    <>
      <UpdateAllQuestion anchor={anchor} isOpen={isOpen} onClose={close} updateAll={updateAll} />
      <Button ref={anchor} className="update-all-button" intent="success" aria-haspopup="dialog" disabled={updateAll.isPending} onClick={open}>
        {t('MY_APPS_UPDATE_ALL_FORM_SUBMIT')}
      </Button>
    </>
  );
};
