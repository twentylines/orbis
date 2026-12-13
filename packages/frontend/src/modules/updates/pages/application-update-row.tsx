import { UpdateDownloadButton } from './update-download-button';
import { motion, useIsPresent } from 'framer-motion';
import { useReducedMotion } from '@/desktop/motion-preferences';
import type { GetInstalledAppsResponse } from '@/api-client/types.gen';
import { AppLogo } from '@/components/app-logo/app-logo';
import { captureConfirmationOpener } from '@/components/ui/Dialog/confirmation-morph';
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
  const reduced = useReducedMotion();
  const present = useIsPresent();
  const { app, info, metadata } = item;
  const [appId, storeId] = info.urn.split(':');
  const appPath = `/apps/${encodeURIComponent(storeId ?? '')}/${encodeURIComponent(appId ?? '')}`;
  const anchor = useRef<HTMLButtonElement>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const busy = Boolean(status) || (app.status !== 'running' && app.status !== 'stopped');

  return (
    <motion.li
      className="desktop-update-app"
      inert={!present}
      exit={{ opacity: 0, height: 0, paddingBlock: 0, minHeight: 0 }}
      transition={{ duration: reduced ? 0 : 0.25 }}
    >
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
        <UpdateDownloadButton
          ref={anchor}
          busy={Boolean(status)}
          available={present}
          aria-label={status ? `${info.name}: ${status}` : `Update ${info.name}`}
          aria-disabled={busy || undefined}
          aria-haspopup="dialog"
          aria-expanded={reviewOpen}
          onClick={(event) => {
            if (busy) return;
            captureConfirmationOpener(event.currentTarget);
            setReviewOpen(true);
          }}
        />
      ) : null}
      <AppUpdateReview
        anchor={anchor}
        open={reviewOpen}
        onClose={() => setReviewOpen(false)}
        urn={info.urn}
        appName={info.name}
        currentVersion={info.version || String(app.version)}
        nextVersion={metadata.latestDockerVersion || String(metadata.latestVersion)}
        busy={busy}
        reviewPath={`${appPath}/update`}
        returnPath="/updates?section=apps"
      />
    </motion.li>
  );
}
