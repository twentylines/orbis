import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { batchUpdateChanged } from '@/desktop/app-event-cache';
import { updateAllAppsMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { useMutation } from '@tanstack/react-query';
import { useRef } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

export const UpdateAllButton = () => {
  const updateDisclosure = useDisclosure();
  const anchor = useRef<HTMLButtonElement>(null);
  const { t } = useTranslation();
  const showError = useErrorToast();

  const updateAll = useMutation({
    meta: { invalidates: batchUpdateChanged },
    ...updateAllAppsMutation(),
    onMutate: () => {
      updateDisclosure.close();
    },
    onSuccess: (result) => {
      if (result?.skipped?.length) toast(result.skipped.join('\n'), { duration: 8000 });
      else toast.loading(t('MY_APPS_UPDATE_ALL_IN_PROGRESS'), { duration: 3000 });
    },
    onError: showError,
  });

  return (
    <>
      <Dialog
        modal={false}
        open={updateDisclosure.isOpen}
        onOpenChange={(open) => {
          if (!open) updateDisclosure.close();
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
            onCancel={updateDisclosure.close}
            onConfirm={() => updateAll.mutate({})}
            pending={updateAll.isPending}
          />
        </AnchoredDialogContent>
      </Dialog>
      <Button
        ref={anchor}
        className="update-all-button"
        intent="success"
        aria-haspopup="dialog"
        disabled={updateAll.isPending}
        onClick={updateDisclosure.open}
      >
        {t('MY_APPS_UPDATE_ALL_FORM_SUBMIT')}
      </Button>
    </>
  );
};
