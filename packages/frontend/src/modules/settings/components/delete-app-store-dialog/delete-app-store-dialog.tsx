import { deleteAppStoreMutation } from '@/api-client/@tanstack/react-query.gen';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { appStoreMutationInvalidation } from '@/desktop/app-event-cache';
import type { AppStore } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { useMutation } from '@tanstack/react-query';
import { type RefObject, useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { AppStoreError } from '../app-stores-table/app-store-error';

type Props = { appStore: AppStore; anchor: RefObject<HTMLButtonElement | null>; open: boolean; onOpenChange: (open: boolean) => void };

export function DeleteAppStoreDialog({ appStore, anchor, open, onOpenChange }: Props) {
  const { t } = useTranslation();
  const list = useRef<HTMLElement | null>(null);
  const deleted = useRef(false);
  const remove = useMutation({
    ...deleteAppStoreMutation(),
    meta: { invalidates: appStoreMutationInvalidation(appStore.slug) },
    onSuccess: () => {
      deleted.current = true;
      toast.success(t('APP_STORE_DELETE_SUCCESS'));
      onOpenChange(false);
    },
  });
  const { reset } = remove;
  useEffect(() => {
    if (!open) return;
    list.current = anchor.current?.closest<HTMLElement>('[data-dialog-focus-fallback]') ?? null;
    deleted.current = false;
    reset();
  }, [open, anchor, reset]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AnchoredDialogContent
        action
        busy={remove.isPending}
        anchor={anchor}
        size="sm"
        data-action-tint="warning"
        className="app-store-dialog"
        onCloseAutoFocus={(event) => {
          if (deleted.current && list.current?.isConnected) {
            event.preventDefault();
            list.current.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>Delete {appStore.name}?</DialogTitle>
        </DialogHeader>
        <DialogDescription>Its apps are no longer offered here.</DialogDescription>
        <ActionConfirmationChoices
          confirmLabel={t('APP_STORE_DELETE_DIALOG_SUBMIT')}
          cancelLabel="Cancel"
          disabled={remove.isPending}
          onCancel={() => onOpenChange(false)}
          onConfirm={() => remove.mutate({ path: { id: appStore.slug } })}
        />
        <AppStoreError error={remove.error as TranslatableError | null} />
      </AnchoredDialogContent>
    </Dialog>
  );
}
