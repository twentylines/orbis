import { clearFrameworkAssets } from './framework-assets';
import { useUserContext } from '@/context/user-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { frameworkAppearanceKey, manageFrameworkPackage, readInstalledFrameworkThemes, type FrameworkPackageAction } from './framework-packages';
import type { WorkspaceAppearanceState } from './framework-workspace-appearance';

export function useFrameworkPackages(accountId: number, active: boolean) {
  const { sessionAbortSignal } = useUserContext();
  const client = useQueryClient();
  const queryKey = ['installed-framework-themes', accountId] as const;
  const mutations = useMutation({
    mutationFn: (action: FrameworkPackageAction) => manageFrameworkPackage(action, sessionAbortSignal),
    meta: { invalidates: false },
    onMutate: () => client.cancelQueries({ queryKey, exact: true }),
    onSuccess: async (data, action) => {
      if (sessionAbortSignal.aborted) return;
      clearFrameworkAssets(sessionAbortSignal);
      client.setQueryData(queryKey, data);
      const appearanceKey = frameworkAppearanceKey(accountId, sessionAbortSignal);
      const appearanceQuery = { queryKey: appearanceKey, exact: true };
      if (action.kind === 'remove' || !data.runtimeAvailable) {
        await client.cancelQueries(appearanceQuery);
        if (sessionAbortSignal.aborted) return;
        client.setQueryData<WorkspaceAppearanceState>(appearanceKey, (previous) => {
          const selected = previous?.appearance;
          if (selected?.mode !== 'framework') return previous;
          if (data.runtimeAvailable && (selected.document.id !== action.id || selected.document.version !== action.version)) return previous;
          return { appearance: { mode: 'default', revision: null } };
        });
      }
      if (data.runtimeAvailable) void client.invalidateQueries(appearanceQuery);
    },
    onError: () => {
      if (!sessionAbortSignal.aborted) void client.invalidateQueries({ queryKey, exact: true });
    },
  });
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      try {
        const result = await readInstalledFrameworkThemes(AbortSignal.any([signal, sessionAbortSignal]));
        const prior = client.getQueryData(queryKey);
        if (!result.runtimeAvailable || JSON.stringify(prior) !== JSON.stringify(result)) clearFrameworkAssets(sessionAbortSignal);
        return result;
      } catch (error) {
        if (!signal.aborted) clearFrameworkAssets(sessionAbortSignal);
        throw error;
      }
    },
    enabled: active && !sessionAbortSignal.aborted && !mutations.isPending,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  return {
    busy: mutations.isPending,
    data: sessionAbortSignal.aborted ? undefined : query.data,
    pending: active && query.isPending,
    error: sessionAbortSignal.aborted ? null : query.error,
    change: mutations.mutateAsync,
    refresh: () => {
      if (active && !mutations.isPending && !sessionAbortSignal.aborted) void query.refetch();
    },
  };
}
