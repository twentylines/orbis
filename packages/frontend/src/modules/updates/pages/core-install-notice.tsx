import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type PropsWithChildren, type RefObject } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import './core-install-notice.css';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { createPortal } from 'react-dom';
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
  setSlot: (node: HTMLDivElement | null) => void;
  setButton: (button: HTMLButtonElement | null) => void;
  setReview: (review: InstallReview | null) => void;
  reviewing: boolean;
  closing: boolean;
  transfer: unknown;
  setTransfer: (value: unknown) => void;
};
const ReviewContext = createContext<ReviewSession | null>(null);
export const useInstallReview = () => useContext(ReviewContext);

// Keep the controls mounted through the closing spring, but retire their
// pointer and keyboard actions as soon as the decision is made.
function InstallChoices({ children }: PropsWithChildren) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  return (
    <motion.div
      className="core-install-expand"
      inert={!present}
      initial={reduced ? false : { height: 0, opacity: 0, scale: 0.91 }}
      animate={{ height: 'auto', opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: reduced ? 1 : 0.92 }}
      transition={
        reduced
          ? { duration: 0 }
          : {
              height: { duration: 0.38, ease: [0.2, 0.8, 0.25, 1] },
              scale: { type: 'spring', stiffness: 390, damping: 24 },
              opacity: { duration: present ? 0.22 : 0.46 },
            }
      }
      onAnimationComplete={() => {
        if (present && document.activeElement?.closest('.core-install-inline')) document.activeElement.scrollIntoView({ block: 'nearest' });
      }}
    >
      {children}
    </motion.div>
  );
}

// A verified download belongs to the signed-in workspace. Only its opener belongs to the route.
export function CoreInstallProvider({ children, session, suspended }: PropsWithChildren<{ session: object; suspended: boolean }>) {
  const intent = useRef(0);
  const [transfer, setTransfer] = useState<unknown>(null);
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const [notice, setReview] = useState<InstallReview | 'submitted' | null>(null);
  const review = notice === 'submitted' ? null : notice;
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [closing, setClosing] = useState(false);
  const reviewing = Boolean(review?.plan);
  const value = useMemo(() => ({ intent, setSlot, setButton, setReview, reviewing, closing, transfer, setTransfer }), [reviewing, closing, transfer]);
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
  // A retiring portal still occupies the card. Release the space only once
  // its spring has finished, including when the route removes the slot.
  useLayoutEffect(() => {
    if (!slot || review) setClosing(false);
  }, [slot, review]);
  const closeReview = (next: 'submitted' | null) => {
    setClosing(Boolean(slot && reviewing));
    setReview(next);
  };
  const submit = () => {
    if (disabled || !review?.plan || client.isMutating({ mutationKey: key, exact: true })) return;
    closeReview('submitted');
    update.mutate({ tag: review.tag, planId: review.plan.planId });
  };
  const title = review?.crossesRuntipiBoundary ? 'Compatibility base changes' : 'Update?';
  const detail = (
    <>
      {review?.warning ? <p role="note">{review.warning}</p> : null}
      {expired ? (
        <p role="alert">Review expired. Start the download again to continue.</p>
      ) : review?.plan ? (
        <p>Orbis will restart automatically.</p>
      ) : null}
    </>
  );
  const cancel = () => {
    closeReview(null);
    requestAnimationFrame(() => button?.focus({ preventScroll: true }));
  };
  const open = Boolean(review && user.operator && !suspended);
  const dismiss = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (open && slot) dismiss.current?.focus({ preventScroll: true });
  }, [slot, open]);
  return (
    <ReviewContext.Provider value={value}>
      {children}
      {slot
        ? createPortal(
            <AnimatePresence onExitComplete={() => setClosing(false)}>
              {open ? (
                <InstallChoices>
                  <fieldset
                    className="core-install-inline"
                    aria-label={title}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.stopPropagation();
                        cancel();
                      }
                    }}
                  >
                    <strong>{title}</strong>
                    {detail}
                    <div>
                      <button type="button" ref={dismiss} onClick={cancel}>
                        Cancel
                      </button>
                      <button type="button" disabled={disabled} onClick={submit}>
                        Update
                      </button>
                    </div>
                  </fieldset>
                </InstallChoices>
              ) : null}
            </AnimatePresence>,
            slot,
          )
        : null}
      {!slot && open ? (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next) cancel();
          }}
        >
          <DialogContent hideClose data-action-pill presentation="confirmation" className="core-install-notice" data-action-tint="warning">
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
            </DialogHeader>
            <DialogDescription>
              {review ? <span>{formatOrbisVersion(review.tag)}</span> : null}
              {detail}
            </DialogDescription>
            <ActionConfirmationChoices cancelLabel="Cancel update" confirmLabel="Update" disabled={disabled} onCancel={cancel} onConfirm={submit} />
          </DialogContent>
        </Dialog>
      ) : null}
    </ReviewContext.Provider>
  );
}
