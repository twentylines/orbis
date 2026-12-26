import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { getAppOptions } from '@/api-client/@tanstack/react-query.gen';
import { backupApp, restartApp, startApp, stopApp, updateApp } from '@/api-client/sdk.gen';
import { readJson } from '@/lib/dashboard-json';
import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { LateInstallDialog } from '@/modules/app/components/dialogs/install-dialog/late-install-dialog';
import { UninstallDialog } from '@/modules/app/components/dialogs/uninstall-dialog/uninstall-dialog';
import type { AppInfo } from '@/types/app.types';
import { appMutationInvalidation } from './app-event-cache';
import { canTryAgain } from './task-retry';

const requests = {
  start: startApp,
  stop: stopApp,
  restart: restartApp,
  backup: backupApp,
  update: ({ path, throwOnError }: { path: { urn: string }; throwOnError: true }) => updateApp({ path, body: { performBackup: true }, throwOnError }),
};

/** Asks for the action anew. The server decides about it as about any other request. */
export function TaskTryAgain({ task, onAccepted }: { task: TaskRecord; onAccepted: () => void }) {
  const { appUrn: urn, action } = task;
  const button = useRef<HTMLButtonElement>(null);
  const noMenuItem = useRef<HTMLElement>(null);
  const showError = useErrorToast();
  const [dialog, setDialog] = useState<{ info: AppInfo; repository?: string; form?: Record<string, unknown> }>();
  const app = useQuery({ ...getAppOptions({ path: { urn } }), retry: false, staleTime: 0 });
  const retry = useMutation({
    meta: { invalidates: appMutationInvalidation(urn, true) },
    mutationFn: async () => {
      const { data, isError } = await app.refetch();
      if (isError || !data) throw new Error('The app could not be checked. Try again in a moment.');
      if (!canTryAgain(action, data)) throw new Error('The app has changed since then. Open it to see its current state.');
      if (action === 'uninstall') return setDialog({ info: data.info });
      if (action === 'install') {
        const path = `/api/app-lifecycle/${encodeURIComponent(urn)}/jobs/${task.id}/install-form`;
        const { form } = await readJson<{ form: Record<string, unknown> | null }>(path, AbortSignal.timeout(10_000), '', 'no-store').catch(() => ({
          form: null,
        }));
        return setDialog({ info: data.info, repository: data.metadata.repository, form: form ?? undefined });
      }
      await requests[action as keyof typeof requests]({ path: { urn }, throwOnError: true });
      onAccepted();
    },
    onError: showError,
  });
  const close = () => setDialog(undefined);
  if (!app.data || (!canTryAgain(action, app.data) && !dialog)) return null;
  return (
    <>
      <button ref={button} part="button" type="button" aria-busy={retry.isPending || undefined} onClick={() => !retry.isPending && retry.mutate()}>
        Try again
      </button>
      {action === 'install' ? (
        <LateInstallDialog
          requireNew
          info={dialog?.info ?? app.data.info}
          repository={dialog?.repository}
          initialValues={dialog?.form}
          isOpen={!!dialog}
          onClose={close}
        />
      ) : null}
      {action === 'uninstall' ? (
        <UninstallDialog anchor={button} menuItem={noMenuItem} info={app.data.info} isOpen={!!dialog} onClose={close} />
      ) : null}
    </>
  );
}
