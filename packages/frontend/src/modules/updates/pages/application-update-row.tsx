import type { GetInstalledAppsResponse } from '@/api-client/types.gen';
import { AppLogo } from '@/components/app-logo/app-logo';
import { confirmationPointer, type ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import { taskProgressLabel } from '@/desktop/task-progress';
import { taskIsActive } from '@/desktop/tasks';
import { AppUpdateReview } from '@/modules/app/components/app-update-review/app-update-review';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { useRef, useState } from 'react';
import { Link } from 'react-router';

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

export function ApplicationUpdateRow({ item, status, operator }: { item: InstalledApp; status?: string; operator: boolean }) {
  const { app, info, metadata } = item;
  const [appId, storeId] = info.urn.split(':');
  const appPath = `/apps/${encodeURIComponent(storeId ?? '')}/${encodeURIComponent(appId ?? '')}`;
  const anchor = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<{ open: boolean; point?: ConfirmationPoint } | null>(null);
  const busy = Boolean(status) || (app.status !== 'running' && app.status !== 'stopped');
  const close = () => setReview((previous) => previous && { ...previous, open: false });

  return (
    <li className="desktop-update-app">
      <Link className="desktop-update-app-info" to={appPath}>
        <AppLogo urn={info.urn} size={42} alt="" />
        <span>
          <strong title={info.name}>{info.name}</strong>
          <small>
            Version {app.version}
            {isAppUpdateAvailable(item) ? ` to ${metadata.latestVersion}` : ''}
          </small>
          {status ? <output className="desktop-update-app-progress">{status}</output> : null}
        </span>
      </Link>
      {operator ? (
        <button
          ref={anchor}
          type="button"
          className="desktop-update-action"
          aria-label={status ? `${info.name}: ${status}` : `Update ${info.name}`}
          aria-disabled={busy || undefined}
          aria-haspopup="dialog"
          onClick={(event) => {
            if (!busy) setReview({ open: true, point: confirmationPointer(event, anchor.current) });
          }}
        >
          {status ? (status === 'Queued for update' ? 'Queued' : 'Updating') : 'Update'}
        </button>
      ) : null}
      {review ? (
        <AppUpdateReview
          anchor={anchor}
          point={review.point}
          open={review.open}
          onClose={close}
          urn={info.urn}
          appName={info.name}
          currentVersion={info.version}
          nextVersion={metadata.latestDockerVersion || String(metadata.latestVersion)}
          busy={busy}
          reviewPath={`${appPath}/update`}
          returnPath="/updates?section=apps"
        />
      ) : null}
    </li>
  );
}
