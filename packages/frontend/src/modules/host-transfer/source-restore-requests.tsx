import { Button } from '@/components/ui/Button';
import { RecoveryProgress } from '@/components/recovery-progress/recovery-progress';
import { useRestoreRequests } from './receiver-request-context';
import { RestoreRequestApiError, restoreRequestStopped, cancelSourceRestoreRequest } from './receiver-request-api';
import { restoreExportStage } from './restore-export-stage';
import { useRef, useState, useLayoutEffect } from 'react';

export function SourceRestoreRequests({ requestId }: { requestId?: string } = {}) {
  const requests = useRestoreRequests();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const generation = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Authority changes must revoke pending work and clear credentials.
  useLayoutEffect(() => {
    generation.current++;
    setError(null);
    setBusy(null);
    return () => {
      generation.current++;
    };
  }, [requests?.authority]);
  const records =
    requests?.snapshot.incoming.filter(
      (value) => (!requestId || value.id === requestId) && !restoreRequestStopped.has(value.status) && value.expiresAt > Date.now(),
    ) ?? [];
  if (!requests || !records.length) return null;
  return (
    <section className="receiver-request-card" aria-label="Servers that copy from this one">
      <h3>Moving to another server</h3>
      <ul className="receiver-request-list">
        {records.map((value) => (
          <li key={value.id}>
            <strong>
              {value.status === 'awaiting-approval'
                ? 'A new server is waiting for you'
                : value.status === 'exporting'
                  ? 'Preparing everything'
                  : value.status === 'sending'
                    ? 'Copying to the new server'
                    : 'Approved'}
            </strong>
            <small>
              Number {value.digits.slice(0, 3)} {value.digits.slice(3)}, until{' '}
              {new Date(value.expiresAt).toLocaleTimeString([], { timeStyle: 'short' })}
            </small>
            {value.exportProgress ? (
              <RecoveryProgress
                label={restoreExportStage(value.exportProgress.stage)}
                completed={value.exportProgress.completedBytes}
                total={value.exportProgress.totalBytes}
              />
            ) : null}
            {value.status === 'sending' ? (
              <RecoveryProgress label="Copying to the new server" completed={value.completedBytes} total={value.totalBytes} />
            ) : null}
            {value.status === 'awaiting-approval' ? (
              <Button
                type="button"
                variant="outline"
                disabled={!requests.available}
                onClick={(event) => requests.review(value.id, event.currentTarget)}
              >
                Look
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null}
                onClick={() => {
                  const token = generation.current;
                  setBusy(value.id);
                  setError(null);
                  void cancelSourceRestoreRequest(value.id)
                    .then((record) => {
                      if (generation.current === token) requests.remember(record);
                    })
                    .catch((error: unknown) => {
                      if (generation.current === token)
                        setError(error instanceof RestoreRequestApiError ? error.message : 'It could not be stopped. Try again.');
                    })
                    .finally(() => {
                      if (generation.current === token) setBusy(null);
                    });
                }}
              >
                {busy === value.id ? 'Cancelling…' : 'Cancel'}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
