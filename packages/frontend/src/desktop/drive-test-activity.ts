import { queryOptions, useQuery } from '@tanstack/react-query';
import type { DriveHealthSample } from '@runtipi/common/schemas/drive-health';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { useServerPath } from './cluster-data';
import { driveTestProgress } from './drive-self-test';
import { useWindowVisible } from './window-visibility';
import type { SystemActivityRecord } from './system-task-activity';

// Only resume polling a previously observed test. Opening the desktop should
// never start a SMART scan on a server with idle disks.
function watchKey(path: string) {
  return `orbis-drive-tests:${path}`;
}

export function watchDriveTests(path: string, active: boolean) {
  try {
    if (active) sessionStorage.setItem(watchKey(path), String(Date.now()));
    else sessionStorage.removeItem(watchKey(path));
  } catch {
    // The query cache still tracks running drives when storage is unavailable.
  }
}
function resumeDriveTests(path: string) {
  try {
    return Date.now() - Number(sessionStorage.getItem(watchKey(path))) < 24 * 60 * 60_000;
  } catch {
    return false;
  }
}

export function driveHealthOptions(path: string) {
  return queryOptions({
    queryKey: ['drive-health', path] as const,
    queryFn: async ({ signal }): Promise<DriveHealthSample> => {
      const response = await dashboardFetch(path, { credentials: 'include', signal });
      if (!response.ok) throw new Error('Drive health could not be loaded.');
      const data: DriveHealthSample = await response.json();
      if (data.available && !data.stale)
        watchDriveTests(
          path,
          data.drives.some((drive) => drive.selfTest.running),
        );
      return data;
    },
    staleTime: 5000,
    refetchIntervalInBackground: false,
  });
}

export function driveTestRecords(sample: DriveHealthSample | undefined, failed: boolean): SystemActivityRecord[] {
  if (!sample?.available) return [];
  const stale = failed || sample.stale;
  return sample.drives
    .filter((drive) => drive.selfTest.running)
    .map((drive) => {
      const completed = driveTestProgress(drive.selfTest, stale);
      return {
        key: `drive-test:${drive.id}`,
        feed: 'drives',
        bucket: 'active',
        title: `Self-test · ${drive.device}`,
        status: stale ? 'Waiting for drive readings' : completed === undefined ? 'Testing drive' : `${completed}% complete`,
        message: drive.model,
        time: Date.parse(drive.sampledAt),
        completed,
        total: 100,
        stale,
        path: '/monitor?section=drives',
        action: 'Drive health',
      };
    });
}

export function useDriveTestActivity(watch = false) {
  const path = useServerPath()('/api/system/drives');
  const visible = useWindowVisible();
  const query = useQuery({
    ...driveHealthOptions(path),
    enabled: ({ state: { data } }) =>
      watch && visible && (Boolean(data?.available && data.drives.some((drive) => drive.selfTest.running)) || resumeDriveTests(path)),
    refetchInterval: ({ state }) => (state.error ? 30_000 : 10_000),
    retry: false,
  });
  return driveTestRecords(query.data, query.isError);
}
