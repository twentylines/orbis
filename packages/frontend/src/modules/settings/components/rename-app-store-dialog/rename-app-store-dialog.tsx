import { updateAppStoreMutation } from '@/api-client/@tanstack/react-query.gen';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { Input } from '@/components/ui/Input';
import { appStoreMutationInvalidation } from '@/desktop/app-event-cache';
import type { AppStore } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { useMutation } from '@tanstack/react-query';
import { type RefObject, useEffect, useState } from 'react';
import { AppStoreError } from '../app-stores-table/app-store-error';

type Props = { appStore: AppStore; anchor: RefObject<HTMLButtonElement | null>; open: boolean; onOpenChange: (open: boolean) => void };

export function RenameAppStoreDialog({ appStore, anchor, open, onOpenChange }: Props) {
  const [name, setName] = useState(appStore.name);
  const rename = useMutation({
    ...updateAppStoreMutation(),
    meta: { invalidates: appStoreMutationInvalidation(appStore.slug) },
    onSuccess: () => onOpenChange(false),
  });
  const { reset } = rename;
  useEffect(() => {
    if (!open) return;
    setName(appStore.name);
    reset();
  }, [open, appStore.name, reset]);
  const save = () => {
    if (name.trim() && !rename.isPending) rename.mutate({ path: { id: appStore.slug }, body: { name: name.trim() } });
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AnchoredDialogContent action inPlace={false} busy={rename.isPending} anchor={anchor} size="sm" className="app-store-dialog">
        <DialogHeader>
          <DialogTitle>Rename app store</DialogTitle>
        </DialogHeader>
        <ActionConfirmationChoices
          confirmLabel="Rename"
          cancelLabel="Cancel"
          disabled={!name.trim() || rename.isPending}
          onCancel={() => onOpenChange(false)}
          onConfirm={save}
        />
        <form
          part="dialog.body"
          className="orbis-dialog-section"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <Input
            label="Name"
            value={name}
            maxLength={16}
            autoComplete="off"
            disabled={rename.isPending}
            onChange={(event) => {
              setName(event.target.value);
              if (rename.isError) reset();
            }}
          />
          <AppStoreError error={rename.error as TranslatableError | null} />
        </form>
      </AnchoredDialogContent>
    </Dialog>
  );
}
