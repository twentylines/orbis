import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { restartApp } from '@/api-client';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { batchLifecycleChanged } from '@/desktop/app-event-cache';
import { useErrorToast } from '@/lib/hooks/use-error-toast';

/** Apps with a local name that still have to restart to use the current one. */
export function WaitingApps() {
  const { t } = useTranslation();
  const showError = useErrorToast();
  const { data } = useQuery(getInstalledAppsOptions());
  const waiting = (data?.installed ?? []).filter(({ app }) => app.status === 'running' && app.exposedLocal && app.pendingRestart);
  const restart = useMutation({
    meta: { invalidates: batchLifecycleChanged },
    mutationFn: async () => {
      const results = await Promise.allSettled(waiting.map(({ info }) => restartApp({ path: { urn: info.urn }, throwOnError: true })));
      for (const result of results) if (result.status === 'rejected') showError(result.reason);
    },
  });
  if (!waiting.length) return null;
  return (
    <InlineFeedback className="mt-2" variant="warning">
      {t('SETTINGS_GENERAL_LOCAL_DOMAIN_RESTART', { apps: waiting.map(({ info }) => info.name).join(', ') })}
      <Button type="button" variant="outline" disabled={restart.isPending} onClick={() => restart.mutate()}>
        {t('SETTINGS_GENERAL_LOCAL_DOMAIN_RESTART_SUBMIT')}
      </Button>
    </InlineFeedback>
  );
}
