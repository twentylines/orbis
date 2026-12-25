import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useAppContext } from '@/context/app-context';
import { hostRequest } from '@/desktop/core-update-api';
import { useHostUpdateWatch } from '@/desktop/host-update-watch';
import { useInstallReview } from './core-install-notice';
import { compatibilityReviewTime } from './use-compatibility-result';

type HostPlan = {
  canDownload?: boolean;
  planId: string;
  targetTag: string;
  backupPolicy?: 'none' | 'automatic';
};

export function useCoreDownload() {
  const { user } = useAppContext();
  const { offer } = useHostUpdateWatch();
  const build = offer?.build;
  const install = useInstallReview();
  const queryClient = useQueryClient();
  const reviewCore = useMutation({
    meta: { invalidates: false },
    mutationKey: ['orbis-compatibility', 'update', user.id, build?.data?.version ?? ''],
    gcTime: compatibilityReviewTime,
    mutationFn: async (tag: string) => {
      if (!install || !offer || !build?.data) throw new Error('Reopen Updates to continue.');
      const intent = ++install.intent.current;
      const installed = build.data.version;
      const deadline = Date.now() + compatibilityReviewTime;
      install.setTransfer(null);
      if (tag !== offer.release?.tag) throw new Error('The selected release changed. Check for updates again.');
      const result = await queryClient.fetchQuery(offer.eligibilityOptions);
      if (intent !== install.intent.current) return;
      if (!result.hostUpdateSupported) return { ...result, installed, deadline, intent };
      const plan = await hostRequest<HostPlan>('plan', { tag });
      if (plan.targetTag !== tag || !plan.planId) throw new Error('The checked release changed. Refresh before updating.');
      if (result.crossesRuntipiBoundary && plan.backupPolicy !== 'automatic')
        throw new Error('The host did not confirm a recovery backup for this base upgrade.');
      if (plan.canDownload === true) {
        while (intent === install.intent.current) {
          if (Date.now() >= deadline) throw new Error('The update plan expired. Check for updates again.');
          const progress = await hostRequest<{ state: string; download?: unknown }>('download', { planId: plan.planId });
          if (progress.state === 'ready') {
            if (intent === install.intent.current && progress.download) install.setTransfer(progress.download);
            break;
          }
          if (progress.state !== 'downloading') throw new Error('Orbis could not download and verify this release. Try again.');
          if (intent !== install.intent.current) return;
          install.setTransfer(progress.download);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
      return { ...result, plan, installed, deadline, intent };
    },
    onSuccess: (result) => {
      if (install && result && result.intent === install.intent.current) install.setReview(result);
    },
    retry: false,
  });
  return () => {
    if (offer?.release && !queryClient.isMutating({ mutationKey: ['orbis-compatibility', 'update', user.id] })) reviewCore.mutate(offer.release.tag);
  };
}
