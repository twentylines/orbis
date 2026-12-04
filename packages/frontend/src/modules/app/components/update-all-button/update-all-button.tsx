import { updateAllAppsMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { confirmationPointer, type ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import type { TranslatableError } from '@/types/error.types';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

export const UpdateAllButton = () => {
  const updateDisclosure = useDisclosure();
  const anchor = useRef<HTMLButtonElement>(null);
  const [point, setPoint] = useState<ConfirmationPoint>();
  const { t } = useTranslation();

  const updateAll = useMutation({
    ...updateAllAppsMutation(),
    onMutate: () => {
      updateDisclosure.close();
    },
    onSuccess: () => {
      toast.loading(t('MY_APPS_UPDATE_ALL_IN_PROGRESS'), { duration: 3000 });
    },
    onError: (e: TranslatableError) => {
      toast.error(t(e.message, e.intlParams));
    },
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
        <AnchoredDialogContent action anchor={anchor} point={point}>
          <DialogHeader>
            <DialogTitle>{t('MY_APPS_UPDATE_ALL_FORM_TITLE')}</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            {t('MY_APPS_UPDATE_ALL_FORM_SUBTITLE_1')} {t('MY_APPS_UPDATE_ALL_FORM_SUBTITLE_2')}
          </DialogDescription>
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
        intent="success"
        aria-haspopup="dialog"
        disabled={updateAll.isPending}
        onClick={(event) => {
          setPoint(confirmationPointer(event, anchor.current));
          updateDisclosure.open();
        }}
      >
        {t('MY_APPS_UPDATE_ALL_FORM_SUBMIT')}
      </Button>
    </>
  );
};
