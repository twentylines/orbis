import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { appLifecycleGetUnfinishedUpdateOptions } from '@/api-client/@tanstack/react-query.gen';
import { appLifecycleFinishUpdate } from '@/api-client/sdk.gen';
import type { UnfinishedUpdateDto } from '@/api-client/types.gen';
import { AskError } from '@/components/error-details/ask-error';
import { plainLine } from '@/components/error-details/plain-line';
import { RawError } from '@/components/error-details/raw-error';
import { Button } from '@/components/ui/Button';
import { appMutationInvalidation } from '@/desktop/app-event-cache';
import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { ConfirmDialog } from '../dialogs/confirm-dialog';
import '../app-job-progress/app-job-progress.css';

type Unfinished = NonNullable<UnfinishedUpdateDto['unfinished']>;
type Props = { appUrn: string; name: string };

const useUnfinishedUpdate = (urn: string) =>
  useQuery({ ...appLifecycleGetUnfinishedUpdateOptions({ path: { urn } }), staleTime: 0, retry: false }).data?.unfinished ?? null;

const backText = (name: string, { withData, keepsVolumes }: NonNullable<Unfinished['back']>) =>
  withData
    ? `${name} gets the version and the data from before the update. What is there now is saved as a backup first.${keepsVolumes ? ' Data in Docker volumes is not part of backups and stays as it is now.' : ''}`
    : `${name} gets the version from before the update. There is no backup from then, so its data stays as it is now.`;

const keepText = (name: string, { back }: Unfinished) =>
  `${name} stays as it is now, with its data. The files of the version before are removed.${back?.withData ? ' The backup from before the update is kept.' : ''}`;

function UpdateChoices({ appUrn, name, unfinished, inTask }: Props & { unfinished: Unfinished; inTask?: boolean }) {
  const showError = useErrorToast();
  const [choice, setChoice] = useState<'back' | 'keep'>('keep');
  const [shown, setShown] = useState<Unfinished | null>(null);
  const finish = useMutation({
    meta: { invalidates: appMutationInvalidation(appUrn, true) },
    mutationFn: ({ requestId, back }: Unfinished) =>
      appLifecycleFinishUpdate({ path: { urn: appUrn }, body: { choice, requestId, ...(choice === 'back' && { back }) }, throwOnError: true }),
    onError: showError,
  });
  const ask = (wanted: typeof choice) => {
    setChoice(wanted);
    setShown(unfinished);
  };
  const back = unfinished.back;
  const button = (wanted: typeof choice, label: string) => {
    const props = { disabled: finish.isPending, onClick: () => ask(wanted) };
    return inTask ? (
      <button part="button" type="button" {...props}>
        {label}
      </button>
    ) : (
      <Button intent="secondary" {...props}>
        {label}
      </Button>
    );
  };
  return (
    <>
      {back ? button('back', 'Go back to the version before') : null}
      {unfinished.keep ? button('keep', 'Keep what is there') : null}
      <ConfirmDialog
        size="sm"
        title={choice === 'back' ? 'Go back to the version before?' : 'Keep what is there?'}
        submitLabel={choice === 'back' ? 'Go back' : 'Keep'}
        intent={choice === 'back' ? 'warning' : 'success'}
        isOpen={!!shown}
        onClose={() => setShown(null)}
        onConfirm={() => {
          setShown(null);
          if (shown) finish.mutate(shown);
        }}
      >
        <span className="text-muted">{choice === 'back' && shown?.back ? backText(name, shown.back) : keepText(name, shown ?? unfinished)}</span>
      </ConfirmDialog>
    </>
  );
}

/** For the task of the update itself, which already says what happened. */
export function UnfinishedUpdateActions({ requestId, ...props }: Props & { requestId: string }) {
  const unfinished = useUnfinishedUpdate(props.appUrn);
  return unfinished?.requestId === requestId ? <UpdateChoices inTask {...props} unfinished={unfinished} /> : null;
}

export function UnfinishedUpdate(props: Props) {
  const unfinished = useUnfinishedUpdate(props.appUrn);
  if (!unfinished) return null;
  const { line, more } = plainLine(unfinished.error ?? '');
  return (
    <section className="app-job-progress" aria-label="Unfinished update">
      <div className="app-job-copy">
        <strong>This update did not finish</strong>
        {line ? <span>{line}</span> : null}
        <span>
          {unfinished.keep ? (
            <>
              Orbis cannot tell whether the new version works.{' '}
              {unfinished.back ? 'Go back to the version before, or keep what is there now.' : 'You can keep what is there now or restore a backup.'}{' '}
              If the new version starts working, Orbis finishes the update by itself.
            </>
          ) : unfinished.back ? (
            'Orbis could not verify the app data. Go back to the version before or restore a backup.'
          ) : (
            'Orbis could not verify the app data. Restore a backup of this app.'
          )}
        </span>
      </div>
      <div className="app-job-control">
        <UpdateChoices {...props} unfinished={unfinished} />
        {unfinished.error ? (
          <AskError
            className="btn btn-secondary"
            error={unfinished.error}
            context={{ action: `Update ${props.name}`, app: props.appUrn, taskId: unfinished.requestId ?? undefined }}
          />
        ) : null}
      </div>
      {unfinished.error && more ? <RawError error={unfinished.error} /> : null}
    </section>
  );
}
