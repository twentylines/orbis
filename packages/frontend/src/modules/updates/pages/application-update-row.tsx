import { UpdateDownloadButton } from './update-download-button';
import { motion, useIsPresent } from 'framer-motion';
import { useReducedMotion } from '@/desktop/motion-preferences';
import type { GetInstalledAppsResponse } from '@/api-client/types.gen';
import { AppLogo } from '@/components/app-logo/app-logo';
import { taskProgressLabel } from '@runtipi/common/schemas/task-labels';
import { taskIsActive } from '@/desktop/tasks';
import { AppUpdateReview } from '@/modules/app/components/app-update-review/app-update-review';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { useRef, useState, type ReactNode } from 'react';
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

export function ApplicationUpdateRow({
  item,
  status,
  operator,
  place,
}: {
  item: InstalledApp;
  status?: string;
  operator: boolean;
  /** The server it is on, when apps of several servers are listed. */
  place?: ReactNode;
}) {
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
      part="list.item"
      {...(status ? { 'data-status': 'busy' } : undefined)}
      className="desktop-update-app"
      inert={!present}
      exit={{ opacity: 0, height: 0, paddingBlock: 0, minHeight: 0 }}
      transition={{ duration: reduced ? 0 : 0.25 }}
    >
      <Link className="desktop-update-app-info" to={appPath}>
        <AppLogo part="list.item.icon" urn={info.urn} size={42} alt="" />
        <span>
          <strong part="list.item.label">{info.name}</strong>
          <small part="list.item.detail">
            Version {app.version}
            {isAppUpdateAvailable(item) ? ` to ${metadata.latestVersion}` : ''}
            {place ? <> · {place}</> : null}
          </small>
          {status ? (
            <output part="status" data-status="busy" className="desktop-update-app-progress">
              {status}
            </output>
          ) : null}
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
          onClick={() => {
            if (busy) return;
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
        busy={busy}
        reviewPath={`${appPath}/update`}
        returnPath="/updates?section=apps"
      />
    </motion.li>
  );
}
