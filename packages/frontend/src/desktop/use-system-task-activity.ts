import { appDataOptions } from './app-data-move';
import { useDriveTestActivity } from './drive-test-activity';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation } from 'react-router';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import { SettingsBundleApiError } from '@/modules/system-backups/settings-bundle-error';
import { useWindowVisible } from './window-visibility';
import { useHostUpdateWatch } from './host-update-watch';
import { resolveSettingsSection } from '@/modules/settings/helpers/settings-catalogue';
import {
  settingsExportActive,
  settingsImportActive,
  systemActivityRecords,
  systemActivityPollInterval,
  type ActivitySourceIssue,
  type SystemActivitySnapshot,
} from './system-task-activity';

const settingsBundles = () => import('@/modules/system-backups/settings-bundle-api');

export function systemActivityReadIssue(label: string, error: unknown) {
  const status = error instanceof SettingsBundleApiError ? error.status : null;
  return status === 404
    ? `${label} is not supported by this server.`
    : status === 401 || status === 403
      ? `${label} is not authorized for this session.`
      : `${label} could not be refreshed. Its current state is unknown.`;
}

export function systemActivityPollingOwner(surface: 'popup' | 'page', pathname: string, search = '') {
  const params = new URLSearchParams(search);
  const scopedApp = params.get('app');
  const pageOwns = pathname === '/tasks' && !(scopedApp && scopedApp.length <= 180 && /^[^:]+:[^:]+$/.test(scopedApp));
  const backupManagerOwns = pathname === '/settings' && resolveSettingsSection(params.get('tab')) === 'backups';
  return !backupManagerOwns && (surface === 'page' || !pageOwns);
}

export function useSystemTaskActivity(open: boolean, surface: 'popup' | 'page' = 'popup'): SystemActivitySnapshot {
  const queryClient = useQueryClient();
  const { user } = useAppContext();
  const { sessionAbortSignal } = useUserContext();
  const visible = useWindowVisible();
  const location = useLocation();
  const enabled = open && visible && user.operator === true && !sessionAbortSignal.aborted;
  const poll = enabled && systemActivityPollingOwner(surface, location.pathname, location.search);
  const key = ['orbis-settings-bundles', user.id];
  const reading = (name: string) =>
    ({ queryKey: [...key, name], enabled, retry: false, staleTime: 1500, refetchIntervalInBackground: false }) as const;
  const exports = useQuery({
    ...reading('exports'),
    queryFn: async ({ signal }) => (await settingsBundles()).readSettingsExports(AbortSignal.any([signal, sessionAbortSignal])),
    refetchInterval: ({ state }) => systemActivityPollInterval(poll, Boolean(state.error), Boolean(state.data?.jobs.some(settingsExportActive))),
  });
  const imports = useQuery({
    ...reading('imports'),
    queryFn: async ({ signal }) => (await settingsBundles()).readSettingsImports(AbortSignal.any([signal, sessionAbortSignal])),
    refetchInterval: ({ state }) =>
      systemActivityPollInterval(poll, Boolean(state.error), Boolean(state.data?.available && state.data.jobs.some(settingsImportActive))),
  });
  const restore = useQuery({
    ...reading('restore'),
    queryFn: async ({ signal }) => (await settingsBundles()).readSettingsRestore(AbortSignal.any([signal, sessionAbortSignal])),
    refetchInterval: ({ state }) => systemActivityPollInterval(poll, Boolean(state.error), state.data?.job?.status === 'running'),
  });
  const data = useQuery(appDataOptions(user.id, enabled));
  const drives = useDriveTestActivity();
  const host = useHostUpdateWatch();
  if (user.operator !== true || sessionAbortSignal.aborted)
    return {
      records: [],
      notices: [{ message: 'System activity is restricted to an authorized operator session.' }],
      loading: false,
      incomplete: true,
    };
  const notices: ActivitySourceIssue[] = [];
  const retryRead = (refetch: (options: { cancelRefetch: boolean }) => unknown) => () => {
    if (enabled && !sessionAbortSignal.aborted) return refetch({ cancelRefetch: false });
  };
  for (const [label, query] of [
    ['Settings backups', exports],
    ['Settings imports', imports],
    ['Settings restore', restore],
  ] as const) {
    if (query.isError) {
      const unsupported = query.error instanceof SettingsBundleApiError && [401, 403, 404].includes(query.error.status);
      notices.push({ message: systemActivityReadIssue(label, query.error), retry: unsupported ? undefined : retryRead(query.refetch) });
    }
  }
  if (imports.data?.available === false && !imports.isError) {
    notices.push({ message: 'Settings imports are unavailable on this server.', retry: retryRead(imports.refetch) });
  }
  if (data.data?.missing)
    notices.push({
      message: data.data.missing.reason ?? `The app data at ${data.data.missing.path} is unavailable. Check that the disk is connected and mounted.`,
    });
  const updateStatusUnavailable = host.unavailable || host.core?.available === false;
  if (updateStatusUnavailable) {
    notices.push({
      message: 'Orbis update status is unavailable. Any shown update is the last reported state.',
      retry: () => {
        if (enabled && !sessionAbortSignal.aborted)
          return queryClient.refetchQueries({ queryKey: ['orbis-host-update-status'], exact: true, type: 'active' }, { cancelRefetch: false });
      },
    });
  }
  const records = systemActivityRecords({
    exports: exports.data?.jobs,
    imports: imports.data?.available === false ? undefined : imports.data?.jobs,
    restore: restore.data?.job,
    core: host.core,
    move: data.data?.move,
    coreStale: updateStatusUnavailable,
  });
  return {
    records: drives.concat(
      records.map((record) => ({
        ...record,
        stale: record.stale || Boolean({ exports, imports, restore, data }[record.feed as string]?.isError),
      })),
    ),
    notices,
    loading: enabled && (exports.isPending || imports.isPending || restore.isPending || (!host.core && !host.unavailable)),
    incomplete: notices.length > 0 || (!host.core && !enabled),
  };
}
