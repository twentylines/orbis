import { AppLogo } from '@/components/app-logo/app-logo';
import { useSSE } from '@/lib/hooks/use-sse';
import { extractAppUrn } from '@/utils/app-helpers';
import type { AppUrn } from '@runtipi/common/types';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, type PropsWithChildren } from 'react';
import toast from 'react-hot-toast';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';
import { useConnectionStore } from '@/stores/connection-store';
import { preferenceChangeEvent } from '@/desktop/appearance-cache';
import { openPages } from '@/desktop/open-pages';
import { knownAppName } from '@/desktop/app-name';
import { appEventAffectsQuery, eventChangesCatalogue } from '@/desktop/app-event-cache';
import { useBrowserPresence } from '@/desktop/browser-presence';
import { useAppContext } from '@/context/app-context';
import { progressSays } from '@/modules/themes/progress/progress-store';
import { AppNotification } from '@/components/notifications/app-notification';
import { clientStatusHintEvent } from '@/components/recovery-progress/operation-status';
import { createTelemetryReceiver } from '@/desktop/telemetry';

const appStreamParams = new URLSearchParams({ client: '1', telemetry: '1' });

const announcePreferences = () => window.dispatchEvent(new Event(preferenceChangeEvent));
const newRefreshBatch = () => ({
  urns: new Set<string>(),
  changedDetails: new Set<string>(),
  catalogue: false,
  reconnect: false,
  app: false,
  context: false,
  tasks: false,
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
});

export const SSEProvider = ({ children }: PropsWithChildren) => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const telemetry = useMemo(() => createTelemetryReceiver(queryClient), [queryClient]);
  useEffect(() => telemetry.reset, [telemetry]);
  const navigate = useNavigate();
  const location = useLocation();
  const { userSettings } = useAppContext();
  const setConnectionStatus = useConnectionStore((state) => state.setStatus);
  const pending = useRef(newRefreshBatch());
  const hasOpened = useRef(false);
  const refresh = ({
    urn,
    catalogue,
    reconnect,
    app,
    context,
    tasks,
    details,
  }: {
    urn?: string;
    catalogue?: boolean;
    reconnect?: boolean;
    app?: boolean;
    context?: boolean;
    tasks?: boolean;
    details?: boolean;
  }) => {
    const batch = pending.current;
    if (urn) {
      batch.urns.add(urn);
      if (details) batch.changedDetails.add(urn);
    }
    batch.catalogue ||= Boolean(catalogue);
    batch.reconnect ||= Boolean(reconnect);
    batch.app ||= Boolean(app);
    batch.context ||= Boolean(context);
    batch.tasks ||= Boolean(tasks);
    if (batch.timer !== undefined) return;
    batch.timer = setTimeout(() => {
      pending.current = newRefreshBatch();
      void queryClient.invalidateQueries({
        predicate: ({ queryKey }) => {
          const id = queryKey[0];
          if (batch.tasks && (id === 'tasks' || id === 'app-job')) return true;
          if (batch.app && id === 'orbis-platform-access' && queryKey[1] === 'apps') return true;
          if (batch.context && id && typeof id === 'object' && '_id' in id && id._id === 'appContext') return true;
          return batch.app && appEventAffectsQuery(queryKey, batch.urns, batch.catalogue, batch.reconnect, batch.changedDetails);
        },
      });
    }, 100);
  };
  useEffect(
    () => () => {
      clearTimeout(pending.current.timer);
      pending.current = newRefreshBatch();
    },
    [],
  );

  const streamStatus = useSSE({
    topic: 'app',
    params: appStreamParams,
    onOpen: () => {
      announcePreferences();
      window.dispatchEvent(new Event(clientStatusHintEvent));
      refresh({ app: true, catalogue: hasOpened.current, reconnect: hasOpened.current, tasks: true });
      hasOpened.current = true;
    },
    onPreferencesChanged: announcePreferences,
    onTasksChanged: () => refresh({ tasks: true }),
    onTelemetry: telemetry.accept,
    onError: telemetry.reset,
    onClientStatusChanged: () => {
      announcePreferences();
      refresh({ context: true });
      window.dispatchEvent(new Event(clientStatusHintEvent));
    },
    onEvent: ({ event, appUrn, error }) => {
      if (error) {
        console.error(error);
      }

      const { appName, appStoreId } = extractAppUrn(appUrn as AppUrn);
      const path =
        appStoreId === '_user' ? `/apps/${encodeURIComponent(appName)}` : `/apps/${encodeURIComponent(appStoreId)}/${encodeURIComponent(appName)}`;
      const notify = (kind: 'success' | 'error', key: string) => {
        publishThemeSound(kind === 'error' ? 'task.failed' : 'task.done');
        if (progressSays(appUrn, event.replace(/_[a-z]+$/, ''))) return;
        toast[kind](
          (item) => (
            <AppNotification
              message={(name) => t(key, { id: name ?? knownAppName(queryClient, appUrn) ?? appName })}
              reason={kind === 'error' ? error?.slice(0, 2000) : undefined}
              event={event}
              urn={appUrn}
              path={path}
              addresses={userSettings}
              onDismiss={() => toast.dismiss(item.id)}
            />
          ),
          {
            id: `app:${appUrn}`,
            duration: kind === 'error' ? Number.POSITIVE_INFINITY : 7000,
            icon: kind === 'success' ? <AppLogo urn={appUrn} size={36} alt="" /> : undefined,
          },
        );
      };

      refresh({
        urn: appUrn,
        app: true,
        catalogue: eventChangesCatalogue(event),
        tasks: true,
        details: event !== 'status_change',
      });

      if (appStoreId === '_user' && event === 'uninstall_success') {
        const pages = openPages();
        if (pages) pages.leave(`/apps/${appName}`, '/apps');
        else if (location.pathname === `/apps/${appName}`) navigate('/apps', { replace: true });
      }

      switch (event) {
        case 'status_change':
          break;
        case 'install_success':
          notify('success', 'APP_INSTALL_SUCCESS');
          break;
        case 'install_error':
          notify('error', 'APP_ERROR_APP_FAILED_TO_INSTALL');
          break;
        case 'start_success':
          notify('success', 'APP_START_SUCCESS');
          break;
        case 'start_error':
          notify('error', 'APP_ERROR_APP_FAILED_TO_START');
          break;
        case 'stop_success':
          notify('success', 'APP_STOP_SUCCESS');
          break;
        case 'stop_error':
          notify('error', 'APP_ERROR_APP_FAILED_TO_STOP');
          break;
        case 'uninstall_success':
          notify('success', 'APP_UNINSTALL_SUCCESS');
          break;
        case 'uninstall_error':
          notify('error', 'APP_ERROR_APP_FAILED_TO_UNINSTALL');
          break;
        case 'update_success':
          notify('success', 'APP_UPDATE_SUCCESS');
          break;
        case 'update_error':
          notify('error', 'APP_ERROR_APP_FAILED_TO_UPDATE');
          break;
        case 'reset_success':
          notify('success', 'APP_RESET_SUCCESS');
          break;
        case 'reset_error':
          notify('error', 'APP_ERROR_APP_FAILED_TO_RESET');
          break;
        case 'restart_success':
          notify('success', 'APP_RESTART_SUCCESS');
          break;
        case 'restart_error':
          notify('error', 'APP_ERROR_APP_FAILED_TO_RESTART');
          break;
        case 'backup_success':
          notify('success', 'APP_BACKUP_SUCCESS');
          break;
        case 'backup_error':
          notify('error', 'APP_BACKUP_ERROR');
          break;
        case 'restore_success':
          notify('success', 'APP_RESTORE_SUCCESS');
          break;
        case 'restore_error':
          notify('error', 'APP_RESTORE_ERROR');
          break;
        default:
          break;
      }
    },
  });

  useEffect(() => {
    setConnectionStatus(streamStatus === 'connecting' ? 'connecting' : streamStatus === 'connected' ? 'connected' : 'reconnecting');
  }, [streamStatus, setConnectionStatus]);

  useBrowserPresence(streamStatus !== 'connected');
  return children;
};
