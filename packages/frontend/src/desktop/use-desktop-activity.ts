import { useMemo } from 'react';
import { useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { getAppQueryKey, getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import type { GetAppDto } from '@/api-client';
import { useBackupRun } from './backup-activity';
import { desktopActivityGroups } from './desktop-activity-state';
import { useDriveTestActivity } from './drive-test-activity';
import { useHostUpdateWatch } from './host-update-watch';
import { useTasks } from './tasks';

export function useDesktopActivity() {
  const tasks = useTasks();
  const queryClient = useQueryClient();
  const { data: installed } = useQuery({ ...getInstalledAppsOptions(), enabled: false });
  const { watch, packageJob } = useHostUpdateWatch();
  const names = useMemo(() => {
    const known = new Map(installed?.installed.map(({ info }) => [info.urn, info.name]));
    for (const { appUrn, status, displayName } of tasks.data?.tasks ?? []) {
      if (displayName || known.has(appUrn) || (status !== 'queued' && status !== 'running')) continue;
      const detail = queryClient.getQueryData<GetAppDto>(getAppQueryKey({ path: { urn: appUrn } }));
      if (detail?.info.name) known.set(appUrn, detail.info.name);
    }
    return known;
  }, [installed, queryClient, tasks.data]);
  const checks = useMutationState({
    filters: { mutationKey: ['orbis-compatibility'], status: 'pending' },
    select: (mutation) => {
      const value = mutation.state.variables;
      const target =
        typeof value === 'string'
          ? value
          : value && typeof value === 'object' && 'tag' in value && typeof value.tag === 'string'
            ? value.tag
            : 'Orbis';
      return {
        id: `compatibility-${mutation.state.submittedAt}-${target}`,
        target,
        operation: String(mutation.options.mutationKey?.[1] ?? 'update'),
        applying: mutation.options.mutationKey?.[4] === 'apply',
      };
    },
  });
  const drives = useDriveTestActivity(true);
  const backup = useBackupRun();
  const records = tasks.data?.tasks ?? [];
  return {
    tasks: records,
    names,
    backup,
    groups: desktopActivityGroups(records, names, watch, packageJob, checks, drives, backup),
  };
}
