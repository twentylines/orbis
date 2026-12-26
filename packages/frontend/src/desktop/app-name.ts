import type { QueryClient } from '@tanstack/react-query';
import type { TaskHistory } from '@runtipi/common/schemas/task-history';
import type { GetAppDto, GetInstalledAppsResponse } from '@/api-client';
import { getAppQueryKey, getInstalledAppsQueryKey } from '@/api-client/@tanstack/react-query.gen';

/** The name an app calls itself, from what this browser already read. */
export function knownAppName(client: QueryClient, urn: string): string | undefined {
  const installed = client.getQueryData<GetInstalledAppsResponse>(getInstalledAppsQueryKey())?.installed.find(({ info }) => info.urn === urn);
  return (
    installed?.info.name ??
    client.getQueryData<GetAppDto>(getAppQueryKey({ path: { urn } }))?.info?.name ??
    client.getQueryData<TaskHistory>(['tasks'])?.tasks.find(({ appUrn, displayName }) => appUrn === urn && displayName)?.displayName
  );
}
