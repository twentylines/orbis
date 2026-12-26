import { useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { Button } from '@/components/ui/Button';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { useAppContext } from '@/context/app-context';
import { BackupAccountFields } from '../system-backups/backup-account-fields';
import { approveRestoreRequest, rejectRestoreRequest, RestoreRequestScope, type IncomingRestoreRequest } from './receiver-request-api';
import { TransferDigits } from './transfer-digits';
import './receiver-request-panel.css';

export function SourceRequestReview({
  request,
  authority,
  disabled,
  onUpdate,
  onClose,
  restoreFocusTo,
}: {
  request: IncomingRestoreRequest | undefined;
  authority: object;
  disabled: boolean;
  onUpdate: (value: IncomingRestoreRequest) => void;
  onClose: () => void;
  restoreFocusTo: RefObject<HTMLElement | null>;
}) {
  const { user } = useAppContext();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const abort = useRef<AbortController | null>(null);
  const scope = useRef(new RestoreRequestScope());
  // biome-ignore lint/correctness/useExhaustiveDependencies: Authority changes must revoke pending work and clear credentials.
  useLayoutEffect(() => {
    scope.current.invalidate();
    abort.current?.abort();
    form.current?.reset();
    setBusy(false);
    setError(null);
    return () => {
      scope.current.invalidate();
      abort.current?.abort();
      form.current?.reset();
    };
  }, [authority, request?.id]);
  const close = () => {
    if (!busy) {
      form.current?.reset();
      onClose();
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!request || request.status !== 'awaiting-approval' || busy || disabled) return;
    const values = new FormData(event.currentTarget);
    const declining = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'reject';
    const credentials = {
      password: String(values.get('password') ?? ''),
      ...(values.get('totpCode') ? { totpCode: String(values.get('totpCode')) } : {}),
    };
    event.currentTarget.reset();
    setError(null);
    if (!credentials.password || (user?.totpEnabled && !/^\d{6}$/.test(credentials.totpCode ?? ''))) {
      setError(user?.totpEnabled ? 'Type your password and authentication code.' : 'Type your password.');
      return;
    }
    const operation = new AbortController();
    abort.current = operation;
    const generation = scope.current.begin();
    setBusy(true);
    void (declining ? rejectRestoreRequest(request.id, credentials, operation.signal) : approveRestoreRequest(request, credentials, operation.signal))
      .then((value) => {
        if (scope.current.current(generation)) onUpdate(value);
      })
      .catch((reason: unknown) => {
        if (scope.current.current(generation)) setError(reason instanceof Error ? reason.message : 'This request could not be approved.');
      })
      .finally(() => {
        if (scope.current.current(generation)) {
          setBusy(false);
          abort.current = null;
        }
      });
  };
  return (
    <Dialog
      open={Boolean(request)}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        size="md"
        className="receiver-request-dialog"
        closeDisabled={busy}
        restoreFocusTo={restoreFocusTo}
        aria-describedby={undefined}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          if (restoreFocusTo.current?.matches(':focus-visible')) {
            event.preventDefault();
            form.current?.querySelector<HTMLInputElement>('input[name=password]')?.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>Move this server</DialogTitle>
        </DialogHeader>
        <form className="modal-body receiver-request-form" ref={form} onSubmit={submit} noValidate>
          {request ? (
            <>
              <p>Another Orbis server wants everything from here: apps, their data and settings. Approve only if it shows this number.</p>
              <TransferDigits value={request.digits} />
              <BackupAccountFields id="source-request" label="Your password on this server" disabled={busy || disabled} />
              {request.status !== 'awaiting-approval' ? <InlineFeedback>This request is over.</InlineFeedback> : null}
              {error ? <InlineFeedback>{error}</InlineFeedback> : null}
              <div className="receiver-request-actions">
                <Button
                  type="submit"
                  name="decision"
                  value="reject"
                  formNoValidate
                  disabled={busy || disabled || request.status !== 'awaiting-approval'}
                >
                  Decline
                </Button>
                <Button
                  type="submit"
                  name="decision"
                  value="approve"
                  intent="primary"
                  disabled={busy || disabled || request.status !== 'awaiting-approval'}
                >
                  {busy ? 'Checking…' : 'Approve'}
                </Button>
              </div>
            </>
          ) : null}
        </form>
      </DialogContent>
    </Dialog>
  );
}
