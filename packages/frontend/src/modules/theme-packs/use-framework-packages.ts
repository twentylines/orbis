import { useUserContext } from '@/context/user-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { frameworkAppearanceKey, manageFrameworkPackage, readInstalledFrameworkThemes, type FrameworkPackageAction } from './framework-packages';

export function useFrameworkPackages(accountId: number, active: boolean) {
  const { sessionAbortSignal } = useUserContext();
  const client = useQueryClient();
  const queryKey = ['installed-framework-themes', accountId] as const;
  const mutations = useMutation({
    mutationFn: (action: FrameworkPackageAction) => manageFrameworkPackage(action, sessionAbortSignal),
    meta: { invalidates: false },
    onMutate: () => client.cancelQueries({ queryKey, exact: true }),
    onSuccess: (data) => {
      if (sessionAbortSignal.aborted) return;
      client.setQueryData(queryKey, data);
      if (data.runtimeAvailable) void client.invalidateQueries({ queryKey: frameworkAppearanceKey(accountId), exact: true });
    },
    onError: () => {
      if (!sessionAbortSignal.aborted) void client.invalidateQueries({ queryKey, exact: true });
    },
  });
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => readInstalledFrameworkThemes(AbortSignal.any([signal, sessionAbortSignal])),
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
