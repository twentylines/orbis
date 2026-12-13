import { getAppComposeDiffOptions, getAppConfigDiffOptions, updateAppMutation } from '@/api-client/@tanstack/react-query.gen';
import { appMutationInvalidation } from '@/desktop/app-event-cache';
import type { TranslatableError } from '@/types/error.types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

export const appUpdateMutationKey = ['app-update'] as const;

export function useAppUpdateReview(urn: string, enabled = true) {
  const config = useQuery({ ...getAppConfigDiffOptions({ path: { urn } }), enabled, networkMode: 'always', retry: false });
  const compose = useQuery({ ...getAppComposeDiffOptions({ path: { urn } }), enabled, networkMode: 'always', retry: false });
  const composeReview = useMemo(() => {
    if (typeof compose.data?.new !== 'string') return null;
    try {
      return { current: JSON.parse(compose.data.current ?? '{}'), next: JSON.parse(compose.data.new) };
    } catch {
      return null;
    }
  }, [compose.data]);
  const configReady = config.isSuccess && typeof config.data?.new === 'string';
  const failed = config.isError || compose.isError || (config.isSuccess && !configReady) || (compose.isSuccess && composeReview === null);
  const checking = config.isFetching || compose.isFetching;
  return {
    config,
    compose,
    composeReview,
    configReady,
    failed,
    checking,
    ready: configReady && compose.isSuccess && composeReview !== null && !checking,
    retry: () => {
      void config.refetch();
      void compose.refetch();
    },
  };
}

export function useAppUpdateRequest(urn: string, onAccepted: (urn: string) => void | Promise<void>) {
  const client = useQueryClient();
  const { t } = useTranslation();
  return useMutation({
    ...updateAppMutation(),
    mutationKey: [...appUpdateMutationKey, urn],
    meta: { invalidates: false },
    onError: (error: TranslatableError) => toast.error(t(error.message, error.intlParams)),
    onSuccess: async (_receipt, variables) => {
      const affectsApp = appMutationInvalidation(variables.path.urn, true);
      await onAccepted(variables.path.urn);
      return client.invalidateQueries({ predicate: ({ queryKey }) => affectsApp(queryKey) });
    },
  });
}
