import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { batchUpdateChanged } from '@/desktop/app-event-cache';
import { updateAllAppsMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { updateAppsOn } from '@/desktop/cluster-app-updates';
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

function UpdateAllQuestion({
  anchor,
  isOpen,
  onClose,
  pending,
  confirm,
  places,
}: UpdateAll & { pending: boolean; confirm: () => void; places?: string }) {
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
        <DialogDescription>
          {places
            ? `Apps on ${places} may restart during the update.`
            : t('MY_APPS_UPDATE_ALL_RESTART', { defaultValue: 'Apps may restart during the update.' })}
        </DialogDescription>
        <ActionConfirmationChoices
          cancelLabel={t('CANCEL')}
          confirmLabel={t('MY_APPS_UPDATE_ALL_FORM_SUBMIT')}
          onCancel={onClose}
          onConfirm={confirm}
          pending={pending}
        />
      </AnchoredDialogContent>
    </Dialog>
  );
}

export function UpdateAllDialog(props: UpdateAll) {
  const updateAll = useUpdateAll(props.onClose);
  return <UpdateAllQuestion {...props} pending={updateAll.isPending} confirm={() => updateAll.mutate({})} />;
}

/** Updates the apps of this server and of the paired ones at once. */
export const UpdateAllButton = ({ here = true, servers = [] }: { here?: boolean; servers?: { id: string; name: string }[] }) => {
  const { t } = useTranslation();
  const { isOpen, open, close } = useDisclosure();
  const anchor = useRef<HTMLButtonElement>(null);
  const updateAll = useUpdateAll(close);
  const queryClient = useQueryClient();
  const updatePaired = useMutation({
    meta: { invalidates: false },
    mutationFn: async () => {
      const outcomes = await updateAppsOn(servers);
      for (const { server, message } of outcomes.filter(({ failed }) => failed)) toast.error(`${server}: ${message}`, { duration: 8000 });
      await queryClient.invalidateQueries({
        predicate: ({ queryKey }) => queryKey[0] === 'tasks' || (queryKey[0] === 'cluster-server' && queryKey[2] === 'apps'),
      });
    },
  });
  const pending = updateAll.isPending || updatePaired.isPending;
  return (
    <>
      <UpdateAllQuestion
        anchor={anchor}
        isOpen={isOpen}
        onClose={close}
        pending={pending}
        places={servers.length ? new Intl.ListFormat('en').format([...servers.map(({ name }) => name), ...(here ? ['this server'] : [])]) : undefined}
        confirm={() => {
          close();
          if (here) updateAll.mutate({});
          if (servers.length) updatePaired.mutate();
        }}
      />
      <Button ref={anchor} className="update-all-button" intent="success" aria-haspopup="dialog" disabled={pending} onClick={open}>
        {t('MY_APPS_UPDATE_ALL_FORM_SUBMIT')}
      </Button>
    </>
  );
};
