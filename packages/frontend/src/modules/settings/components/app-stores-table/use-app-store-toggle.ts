import { getAllAppStoresQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { updateAppStore, type GetAllAppStoresResponse } from '@/api-client';
import { appStoreMutationInvalidation } from '@/desktop/app-event-cache';
import { useAutosavedToggle } from '@/modules/settings/hooks/use-autosaved-toggle';
import type { AppStore } from '@/types/app.types';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

/** Whether the apps of a store are offered. */
export function useAppStoreToggle(appStore: AppStore) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  return useAutosavedToggle({
    id: `app-store-enabled:${appStore.slug}`,
    scope: `app-store:${appStore.slug}`,
    saved: appStore.enabled,
    save: async (checked, signal) => {
      const allKey = getAllAppStoresQueryKey();
      try {
        const { data } = await updateAppStore({ path: { id: appStore.slug }, body: { enabled: checked }, signal, throwOnError: true });
        if (data?.success !== true) throw new Error('The app store did not confirm the change.');
        await queryClient.cancelQueries({ queryKey: allKey });
        signal.throwIfAborted();
        queryClient.setQueryData<GetAllAppStoresResponse>(
          allKey,
          (current) =>
            current && { appStores: current.appStores.map((store) => (store.slug === appStore.slug ? { ...store, enabled: checked } : store)) },
        );
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && error.message === 'APP_STORE_REFRESH_ERROR') throw new Error(t(error.message, { stores: appStore.name }));
        throw new Error('The app store change could not be confirmed. Try again.');
      } finally {
        if (!signal.aborted) {
          const affectsStore = appStoreMutationInvalidation(appStore.slug);
          void queryClient.invalidateQueries({ predicate: ({ queryKey }) => affectsStore(queryKey) });
        }
      }
    },
  });
}
