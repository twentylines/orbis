import { UpdateDownloadButton } from './update-download-button';
import type { GetInstalledAppsResponse } from '@/api-client/types.gen';
import { taskProgressLabel } from '@runtipi/common/schemas/task-labels';
import { taskIsActive } from '@/desktop/tasks';
import { AppUpdateReview } from '@/modules/app/components/app-update-review/app-update-review';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { useRef, useState } from 'react';
import { AppUpdateLine, versionsOf } from './app-update-line';
import type { Elsewhere } from './update-question';

type InstalledApp = GetInstalledAppsResponse['installed'][number];
export const isAppUpdateAvailable = ({ app, metadata }: InstalledApp) =>
  Number(app.version) < Number(metadata.latestVersion) && app.ignoredVersion !== metadata.latestVersion;

export function applicationUpdateActivity(tasks: readonly TaskRecord[]) {
  const active = new Map<string, TaskRecord>();
  for (const task of tasks) {
    if (task.action !== 'update' || !taskIsActive(task)) continue;
    const previous = active.get(task.appUrn);
    if (!previous || Date.parse(task.updatedAt) > Date.parse(previous.updatedAt)) active.set(task.appUrn, task);
  }
  return active;
}

export function applicationUpdateStatus(item: InstalledApp, task: TaskRecord | undefined, submitting: boolean) {
  if (task) {
    return task.status === 'queued' ? 'Queued for update' : (taskProgressLabel(task) ?? 'Updating');
  }
  if (item.app.status === 'updating') return 'Updating';
  return submitting ? 'Submitting update' : undefined;
}

export function ApplicationUpdateRow({
  item,
  status,
  operator,
  elsewhere,
  here,
}: {
  item: InstalledApp;
  status?: string;
  operator: boolean;
  /** The other servers with the same update. */
  elsewhere?: Elsewhere;
  /** The name of this server. */
  here: string;
}) {
  const { app, info, metadata } = item;
  const [appId, storeId] = info.urn.split(':');
  const appPath = `/apps/${encodeURIComponent(storeId ?? '')}/${encodeURIComponent(appId ?? '')}`;
  const anchor = useRef<HTMLButtonElement>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const busy = Boolean(status) || (app.status !== 'running' && app.status !== 'stopped');

  return (
    <AppUpdateLine
      urn={info.urn}
      name={info.name}
      versions={versionsOf(item, isAppUpdateAvailable(item))}
      status={status}
      appPath={appPath}
      source={info.source}
      nextVersion={metadata.latestDockerVersion}
    >
      {(present) => (
        <>
          {operator ? (
            <UpdateDownloadButton
              ref={anchor}
              busy={Boolean(status)}
              available={present}
              aria-label={status ? `${info.name}: ${status}` : `Update ${info.name}`}
              aria-disabled={busy || undefined}
              aria-haspopup="dialog"
              aria-expanded={reviewOpen}
              onClick={() => {
                if (!busy) setReviewOpen(true);
              }}
            />
          ) : null}
          <AppUpdateReview
            anchor={anchor}
            open={reviewOpen}
            onClose={() => setReviewOpen(false)}
            urn={info.urn}
            appName={info.name}
            busy={busy}
            elsewhere={elsewhere}
            only={{ name: here }}
            reviewPath={`${appPath}/update`}
            returnPath="/updates?section=apps"
          />
        </>
      )}
    </AppUpdateLine>
  );
}
