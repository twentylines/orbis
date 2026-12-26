import { AskError } from '@/components/error-details/ask-error';
import { ErrorDetails } from '@/components/error-details/error-details';
import { briefly } from '@/components/error-details/plain-line';
import { lastPortChange } from '@/desktop/port-changes';
import { useTasks } from '@/desktop/tasks';
import { getAppOptions } from '@/api-client/@tanstack/react-query.gen';
import { appDestinations } from '@/desktop/app-destinations';
import { requestAppLaunch } from '@/desktop/app-launch-event';
import { primaryAppAddress } from '@/desktop/app-opening';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { taskLabels } from '@runtipi/common/schemas/task-labels';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { NoticeAction } from './notice-action';

type Props = {
  /** The name is known as soon as the app was read. */
  message: (name?: string) => string;
  reason?: string;
  event: string;
  urn: string;
  path: string;
  addresses: { localDomain?: string; sslPort?: number };
  onDismiss: () => void;
};

export function AppNotification({ message, reason, event, urn, path, addresses, onDismiss }: Props) {
  const failed = event.endsWith('_error');
  const openable = ['install_success', 'start_success', 'restart_success', 'update_success', 'reset_success', 'restore_success'].includes(event);
  const app = useQuery({ ...getAppOptions({ path: { urn } }), enabled: failed || openable, retry: false, staleTime: 0 });
  const tried = taskLabels[event.replace(/_error$/, '') as TaskRecord['action']];
  const navigate = useNavigate();
  const access = usePlatformAccess();
  const entry = app.data?.app && app.data.info && app.data.metadata ? app.data : undefined;
  const tasks = useTasks(openable);
  reason ??= entry ? lastPortChange(tasks.data?.tasks, urn, entry.info.name, entry.app?.port, event) : undefined;
  const url = entry ? primaryAppAddress(appDestinations(entry, addresses, window.location.hostname, access), window.location.origin) : undefined;
  const installed = entry?.app && entry.app.status !== 'missing';
  const destination = failed ? (installed ? `${path}?tab=logs` : '/tasks') : event === 'backup_success' ? `${path}?tab=backups` : path;
  const label = failed ? (installed ? 'View logs' : 'View tasks') : event === 'backup_success' ? 'View backups' : 'View app';
  return (
    <>
      <p {...(reason ? { part: 'notification.title' } : { part: 'notification.text' })}>{message(app.data?.info?.name)}</p>
      {reason && failed ? (
        <ErrorDetails error={reason} room={briefly} part="notification.text" />
      ) : reason ? (
        <p part="notification.text">{reason}</p>
      ) : null}
      {event === 'uninstall_success' ? null : openable && url && entry ? (
        <NoticeAction
          onClick={() => {
            if (!requestAppLaunch({ urn, name: entry.info.name, launchUrl: url, manageUrl: path, categories: entry.info.categories }))
              void navigate(path);
            onDismiss();
          }}
        >
          Open
        </NoticeAction>
      ) : (
        <NoticeAction
          onClick={() => {
            void navigate(destination);
            onDismiss();
          }}
          beside={
            reason && failed ? (
              <AskError
                className="orbis-notification-action"
                error={reason}
                context={{ action: `${tried} ${app.data?.info?.name ?? urn.split(':')[0]}`, app: urn, page: path }}
                onAsk={onDismiss}
              />
            ) : null
          }
        >
          {label}
        </NoticeAction>
      )}
    </>
  );
}
