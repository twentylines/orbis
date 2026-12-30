import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { refusal, requestJson } from '@/lib/dashboard-json';
import { backupRefusal } from '@/modules/system-backups/backup-api';

export type SshAccess = { available: false } | { available: true; enabled: boolean; user: string | null; address: string | null };
export type SshChange = { enabled: false } | { enabled: true; password: string; totpCode?: string };
const key = ['ssh-access'] as const;
/** Only a refusal of the password names the field it belongs to. */
const refused = (response: Response) => (response.status === 403 ? backupRefusal(response) : refusal(response));

export const requestSsh = async (change?: SshChange, signal?: AbortSignal) =>
  (await requestJson('/api/host-updates/ssh', { body: change, signal, timeout: 50_000, refused })) as SshAccess;

export function useSsh(needed = true) {
  const { user } = useAppContext();
  return useQuery({
    queryKey: key,
    enabled: useWindowVisible() && needed && user.operator === true,
    retry: false,
    staleTime: 15_000,
    queryFn: ({ signal }) => requestSsh(undefined, signal),
  });
}

export function useSshChange(done: () => void) {
  const client = useQueryClient();
  return useMutation({
    meta: { invalidates: false },
    mutationFn: async (change: SshChange) => {
      await client.cancelQueries({ queryKey: key, exact: true });
      return requestSsh(change);
    },
    onSuccess: (now) => {
      client.setQueryData(key, now);
      done();
    },
    onError: () => client.invalidateQueries({ queryKey: key }),
  });
}
