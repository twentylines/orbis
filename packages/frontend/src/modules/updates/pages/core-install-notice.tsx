import {
  createContext,
  Suspense,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
  type RefObject,
} from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { SystemPrompt } from '@/components/notifications/orbis-toaster';
import { useAppContext } from '@/context/app-context';
import { applyCoreUpdate, type ReleaseCompatibility } from '@/desktop/core-update-api';
import { duringCoreUpdateRequest } from '@/desktop/core-update-request';
import { coreHostCanPlan, coreWatchIsActive, validCoreUpdate } from '@/desktop/core-update-state';
import { rememberAcceptedCoreUpdate, useHostUpdateWatch } from '@/desktop/host-update-watch';
import { mayLeavePages, openPages } from '@/desktop/open-pages';
import { orbisName } from '@/desktop/orbis-version';
import { useReviewExpired } from '@/desktop/use-review-expired';
import { createLazy } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';

const coreInstallChoicesPortal = createLazy(
  () => import('./core-install-choices'),
  (module) => module.CoreInstallChoicesPortal,
);
const CoreInstallChoicesPortal = coreInstallChoicesPortal.Component;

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
  const start = ({ tag, plan, deadline }: InstallReview) => {
    if (!plan || Date.now() >= deadline || client.isMutating({ mutationKey: key, exact: true })) return;
    closeReview('submitted');
    update.mutate({ tag, planId: plan.planId });
  };
  const submit = () => {
    if (disabled || !review?.plan) return;
    if (!openPages()) return start(review);
    const asked = intent.current;
    void mayLeavePages().then((agreed) => agreed && intent.current === asked && start(review));
  };
  const title = review?.crossesRuntipiBoundary ? 'Runtipi base changes' : 'Update?';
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
  useIdlePreload(coreInstallChoicesPortal.preload, Boolean(slot || review));
  useEffect(() => {
    if (slot) coreInstallChoicesPortal.preload();
  }, [slot]);
  const dismiss = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (open && slot) dismiss.current?.focus({ preventScroll: true });
  }, [slot, open]);
  return (
    <ReviewContext.Provider value={value}>
      {children}
      {slot ? (
        <Suspense fallback={null}>
          <CoreInstallChoicesPortal
            slot={slot}
            open={open}
            title={title}
            detail={detail}
            disabled={disabled}
            dismiss={dismiss}
            cancel={cancel}
            submit={submit}
            onExitComplete={() => setClosing(false)}
          />
        </Suspense>
      ) : null}
      {!slot && open && review ? (
        <SystemPrompt
          message={
            <>
              <strong>{review.crossesRuntipiBoundary ? `${title} · ${orbisName(review.tag)}` : `Update to ${orbisName(review.tag)}?`}</strong>
              <div>{detail}</div>
            </>
          }
          cancelLabel="Cancel update"
          confirmLabel="Update"
          disabled={disabled}
          onCancel={cancel}
          onConfirm={submit}
        />
      ) : null}
    </ReviewContext.Provider>
  );
}
