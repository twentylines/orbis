import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';

export function useAppNames(enabled = true) {
  const { data } = useQuery({ ...getInstalledAppsOptions(), enabled });
  return useMemo(() => new Map(data?.installed.map(({ info }) => [info.urn, info.name])), [data]);
}
