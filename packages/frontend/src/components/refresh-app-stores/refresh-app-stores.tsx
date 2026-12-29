import { useErrorToast } from '@/lib/hooks/use-error-toast';
import { pullAppStoresMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { appStoreMutationInvalidation } from '@/desktop/app-event-cache';
import type { TranslatableError } from '@/types/error.types';
import { IconRefresh } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import './refresh-app-stores.css';

export function RefreshAppStoresButton({ short = false }: { short?: boolean }) {
  const queryClient = useQueryClient();
  const showError = useErrorToast();
  const [showProgress, setShowProgress] = useState(false);
  const refresh = useMutation({
    ...pullAppStoresMutation(),
    retry: false,
    meta: { invalidates: false },
    onSuccess: async () => {
      const affectsCatalogue = appStoreMutationInvalidation();
      await queryClient.invalidateQueries({ predicate: ({ queryKey }) => affectsCatalogue(queryKey) });
      toast.success('App stores refreshed.');
    },
    onError: (error: TranslatableError) => showError(error),
  });
  useEffect(() => {
    if (!refresh.isPending) {
      setShowProgress(false);
      return;
    }
    const timer = window.setTimeout(() => setShowProgress(true), 350);
    return () => window.clearTimeout(timer);
  }, [refresh.isPending]);
  return (
    <Button
      variant={short ? 'outline' : undefined}
      aria-label={short ? 'Refresh stores' : undefined}
      className="refresh-app-stores"
      onClick={() => refresh.mutate({})}
      disabled={refresh.isPending}
      aria-busy={refresh.isPending || undefined}
      data-progress={showProgress || undefined}
    >
      <IconRefresh size={18} aria-hidden="true" />
      <span>{short ? 'Refresh' : showProgress ? 'Refreshing stores…' : 'Refresh stores'}</span>
    </Button>
  );
}
