import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { restartApp, startApp, stopApp } from '@/api-client';
import { useUserContext } from '@/context/user-context';
import { useAppContext } from '@/context/app-context';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import type { TranslatableError } from '@/types/error.types';
import type { AppCommand } from './search-intent';
import { appMutationInvalidation } from './app-event-cache';

export type SearchAppAction = { action: AppCommand; urn: string; name: string };
const labels = { start: 'Start', stop: 'Stop', restart: 'Restart' };
type Props = {
  request: SearchAppAction;
  onClose: () => void;
  /** Asks another server instead of this one. */
  run?: () => void;
};
export default function SearchAppActionDialog({ request, onClose, run }: Props) {
  const { sessionAbortSignal } = useUserContext();
  const { user } = useAppContext();
  const { t } = useTranslation();
  const [error, setError] = useState<TranslatableError | null>(null);
  const mutation = useMutation({
    meta: { invalidates: appMutationInvalidation(request.urn, true) },
    mutationFn: async () => {
      if (!user.operator || sessionAbortSignal.aborted) throw new Error('Your session ended. Sign in again.');
      setError(null);
      const options = { path: { urn: request.urn }, signal: sessionAbortSignal, throwOnError: true as const };
      if (request.action === 'start') await startApp(options);
      else if (request.action === 'stop') await stopApp(options);
      else await restartApp(options);
    },
    onSuccess: onClose,
    onError: setError,
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !mutation.isPending) onClose();
      }}
    >
      <PressedDialogContent kind="question" inPlace busy={mutation.isPending} size="sm" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>
            {labels[request.action]} {request.name}?
          </DialogTitle>
        </DialogHeader>
        {error ? <p role="alert">{t(error.message, error.intlParams)}</p> : null}
        <ActionConfirmationChoices
          cancelLabel="Cancel"
          confirmLabel={labels[request.action]}
          pending={mutation.isPending}
          cancelDisabled={mutation.isPending}
          onCancel={onClose}
          onConfirm={() => {
            if (!run) return mutation.mutate();
            onClose();
            run();
          }}
        />
      </PressedDialogContent>
    </Dialog>
  );
}
