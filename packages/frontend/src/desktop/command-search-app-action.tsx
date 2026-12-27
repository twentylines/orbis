import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { restartApp, startApp, stopApp } from '@/api-client';
import { useUserContext } from '@/context/user-context';
import { useAppContext } from '@/context/app-context';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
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
      <PressedDialogContent kind="question" busy={mutation.isPending} size="sm">
        <DialogHeader>
          <DialogTitle>
            {labels[request.action]} {request.name}?
          </DialogTitle>
        </DialogHeader>
        <DialogDescription>
          {request.action === 'start'
            ? 'Start this app and its services.'
            : request.action === 'restart'
              ? 'All data will be retained. The app will be briefly unavailable while it restarts.'
              : 'The app will be unavailable until it is started again. Its data will be retained.'}
        </DialogDescription>
        {error ? <p role="alert">{t(error.message, error.intlParams)}</p> : null}
        <DialogFooter>
          <Button data-cancel intent="secondary" disabled={mutation.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            intent={request.action === 'start' ? 'primary' : 'danger'}
            loading={mutation.isPending}
            onClick={() => {
              if (!run) return mutation.mutate();
              onClose();
              run();
            }}
          >
            {labels[request.action]}
          </Button>
        </DialogFooter>
      </PressedDialogContent>
    </Dialog>
  );
}
