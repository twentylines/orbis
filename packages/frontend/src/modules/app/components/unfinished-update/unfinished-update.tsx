import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { appLifecycleGetUnfinishedUpdateOptions } from '@/api-client/@tanstack/react-query.gen';
import { appLifecycleFinishUpdate } from '@/api-client/sdk.gen';
import type { UnfinishedUpdateDto } from '@/api-client/types.gen';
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
  const [isOpen, setOpen] = useState(false);
  const finish = useMutation({
    meta: { invalidates: appMutationInvalidation(appUrn, true) },
    mutationFn: () => appLifecycleFinishUpdate({ path: { urn: appUrn }, body: { choice, requestId: unfinished.requestId }, throwOnError: true }),
    onError: showError,
  });
  const ask = (wanted: typeof choice) => {
    setChoice(wanted);
    setOpen(true);
  };
  const back = unfinished.back;
  const button = (wanted: typeof choice, label: string) => {
    const props = { disabled: finish.isPending, onClick: () => ask(wanted) };
    return inTask ? (
      <button type="button" {...props}>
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
      {button('keep', 'Keep what is there')}
      <ConfirmDialog
        size="sm"
        title={choice === 'back' ? 'Go back to the version before?' : 'Keep what is there?'}
        submitLabel={choice === 'back' ? 'Go back' : 'Keep'}
        intent={choice === 'back' ? 'warning' : 'success'}
        isOpen={isOpen}
        onClose={() => setOpen(false)}
        onConfirm={() => {
          setOpen(false);
          finish.mutate();
        }}
      >
        <span className="text-muted">{choice === 'back' && back ? backText(name, back) : keepText(name, unfinished)}</span>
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
  return (
    <section className="app-job-progress" aria-label="Unfinished update">
      <div className="app-job-copy">
        <strong>This update did not finish</strong>
        {unfinished.error ? <span>{unfinished.error}</span> : null}
        <span>
          Orbis cannot tell whether the new version works.{' '}
          {unfinished.back
            ? 'Go back to the version before, or keep what is there now.'
            : 'There is no backup from before the update to go back to, but you can keep what is there now.'}{' '}
          If the new version starts working, Orbis finishes the update by itself.
        </span>
      </div>
      <div className="app-job-control">
        <UpdateChoices {...props} unfinished={unfinished} />
      </div>
    </section>
  );
}
