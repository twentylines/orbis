import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { refusal, requestJson } from '@/lib/dashboard-json';
import { useAutosavedToggle } from './use-autosaved-toggle';

export type SshAccess = { available: false } | { available: true; enabled: boolean; user: string | null; address: string | null };
const key = ['ssh-access'] as const;

export async function requestSsh(signal: AbortSignal, enabled?: boolean) {
  const body = enabled === undefined ? undefined : { enabled };
  return (await requestJson('/api/host-updates/ssh', { body, signal, timeout: 50_000, refused: (response) => refusal(response) })) as SshAccess;
}

export function useSsh(needed = true) {
  const { user } = useAppContext();
  return useQuery({
    queryKey: key,
    enabled: useWindowVisible() && needed && user.operator === true,
    retry: false,
    staleTime: 15_000,
    queryFn: ({ signal }) => requestSsh(signal),
  });
}

export function useSshToggle() {
  const client = useQueryClient();
  const { data } = useSsh();
  return useAutosavedToggle({
    id: 'ssh',
    scope: 'ssh-access',
    saved: data?.available === true && data.enabled,
    disabled: !data?.available,
    save: async (enabled, signal) => {
      const saved = await requestSsh(signal, enabled);
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData(key, saved);
    },
  });
}
