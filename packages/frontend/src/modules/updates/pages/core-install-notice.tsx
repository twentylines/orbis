import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type PropsWithChildren, type RefObject } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import './core-install-notice.css';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useAppContext } from '@/context/app-context';
import { applyCoreUpdate, type ReleaseCompatibility } from '@/desktop/core-update-api';
import { duringCoreUpdateRequest } from '@/desktop/core-update-request';
import { coreHostCanPlan, coreWatchIsActive, validCoreUpdate } from '@/desktop/core-update-state';
import { rememberAcceptedCoreUpdate, useHostUpdateWatch } from '@/desktop/host-update-watch';
import { formatOrbisVersion } from '@/desktop/orbis-version';
import { useReviewExpired } from '@/desktop/use-review-expired';

type InstallReview = ReleaseCompatibility & { installed: string; deadline: number; plan?: { planId: string } };
type ReviewSession = {
  intent: RefObject<number>;
  setButton: (button: HTMLButtonElement | null) => void;
  setReview: (review: InstallReview | null) => void;
  reviewing: boolean;
  transfer: unknown;
  setTransfer: (value: unknown) => void;
};
const ReviewContext = createContext<ReviewSession | null>(null);
export const useInstallReview = () => useContext(ReviewContext);

// A verified download belongs to the signed-in workspace. Only its opener belongs to the route.
export function CoreInstallProvider({ children, session, suspended }: PropsWithChildren<{ session: object; suspended: boolean }>) {
  const intent = useRef(0);
  const [transfer, setTransfer] = useState<unknown>(null);
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const [notice, setReview] = useState<InstallReview | 'submitted' | null>(null);
  const review = notice === 'submitted' ? null : notice;
  const anchor = useMemo(() => ({ current: button }), [button]);
  const reviewing = Boolean(review?.plan);
  const value = useMemo(() => ({ intent, setButton, setReview, reviewing, transfer, setTransfer }), [reviewing, transfer]);
  const { user } = useAppContext();
  const { core, watch, unavailable } = useHostUpdateWatch();
  const client = useQueryClient();
  const expired = useReviewExpired(review?.deadline);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a review must expire on session, suspension, or permission changes.
  useLayoutEffect(() => {
    setReview(null);
    setTransfer(null);
    return () => {
      intent.current += 1;
    };
  }, [session, suspended, user.id, user.operator]);

  const key = ['orbis-compatibility', 'update', user.id, review?.installed ?? '', 'apply'];
  const update = useMutation({
    mutationKey: key,
    mutationFn: ({ tag, planId }: { tag: string; planId: string }) =>
      duringCoreUpdateRequest(
        async (submitted) => {
          submitted(planId);
          const result = await applyCoreUpdate(planId, tag);
          if (result.jobId !== planId || !validCoreUpdate(result.jobId, tag)) throw new Error('The host returned an incomplete update response.');
          rememberAcceptedCoreUpdate(result.jobId, tag);
          return result;
        },
        { targetTag: tag },
      ),
    onSettled: () => client.invalidateQueries({ queryKey: ['orbis-host-update-status'] }),
    retry: false,
  });
  const disabled =
    !review?.plan || expired || unavailable || !coreHostCanPlan(core, review?.installed) || coreWatchIsActive(watch) || update.isPending;
  const submit = () => {
    if (disabled || !review?.plan || client.isMutating({ mutationKey: key, exact: true })) return;
    setReview('submitted');
    update.mutate({ tag: review.tag, planId: review.plan.planId });
  };
  const content = (
    <>
      <DialogHeader>
        <DialogTitle>{review?.crossesRuntipiBoundary ? 'Compatibility base changes' : 'Update Orbis?'}</DialogTitle>
      </DialogHeader>
      <DialogDescription>
        {review ? <span>{formatOrbisVersion(review.tag)}</span> : null}
        {review?.warning ? <p role="note">{review.warning}</p> : null}
        {expired ? (
          <p role="alert">Review expired. Start the download again to continue.</p>
        ) : review?.plan ? (
          <p>Orbis will restart automatically.</p>
        ) : null}
      </DialogDescription>
      <ActionConfirmationChoices
        cancelLabel="Cancel update"
        confirmLabel="Update Orbis"
        disabled={disabled}
        onCancel={() => setReview(null)}
        onConfirm={submit}
      />
    </>
  );
  const props = { className: 'core-install-notice', 'data-action-tint': 'warning' };
  return (
    <ReviewContext.Provider value={value}>
      {children}
      <Dialog
        modal={!button}
        open={Boolean(review && user.operator && !suspended)}
        onOpenChange={(open) => {
          if (!open) setReview(null);
        }}
      >
        {/* Unmount the portal on submit so the return animation only plays on dismissal. */}
        {notice === 'submitted' ? null : button ? (
          <AnchoredDialogContent anchor={anchor} action {...props}>
            {content}
          </AnchoredDialogContent>
        ) : (
          <DialogContent hideClose data-action-pill presentation="confirmation" {...props}>
            {content}
          </DialogContent>
        )}
      </Dialog>
    </ReviewContext.Provider>
  );
}
