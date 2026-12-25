import { sounds, type SoundName } from '@runtipi/common/schemas/theme/registry';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dashboardFetch } from '@/lib/dashboard-session-transport';

export type OwnSound = { name: string; seconds: number; url: string };
type OwnSounds = Partial<Record<SoundName, OwnSound>>;
const key = (accountId: number) => ['themes', 'own-sounds', accountId];

async function ask<Answer>(path: string, init: RequestInit = {}) {
  const response = await dashboardFetch(`/api/themes/sounds${path}`, { credentials: 'same-origin', cache: 'no-store', ...init });
  if (response.ok) return (await response.json()) as Answer;
  const problem = (await response.json().catch(() => null)) as { message?: unknown } | null;
  throw new Error(typeof problem?.message === 'string' ? problem.message : 'The server did not answer. Try again.');
}

/** The sounds somebody chose for themselves. They stand above those of any theme. */
export function useOwnSounds(accountId: number, enabled: boolean) {
  return useQuery({
    queryKey: key(accountId),
    queryFn: async ({ signal }) => {
      const { sounds: own } = await ask<{ sounds: OwnSounds }>('', { signal });
      return Object.fromEntries(Object.entries(own).filter(([event]) => Object.hasOwn(sounds, event))) as OwnSounds;
    },
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

/** Without a file the sound of the theme comes back. */
export function useOwnSoundChange(accountId: number) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ event, file }: { event: SoundName; file: File | null }) => {
      if (!file) return ask(`/${event}`, { method: 'DELETE' });
      const body = new FormData();
      body.set('sound', file);
      return ask(`/${event}`, { method: 'PUT', body });
    },
    onSettled: () => client.invalidateQueries({ queryKey: key(accountId) }),
  });
}
