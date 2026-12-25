import { useEffect, useRef, type RefObject } from 'react';

type Reading = { isFetching: boolean; isError: boolean; refetch: () => Promise<unknown> };

/** Retry leaves the keyboard on the refreshed heading, or back on Retry when the reading failed again. */
export function useReadingRetry({ isFetching, isError, refetch }: Reading, ready: boolean, heading: RefObject<HTMLElement | null>) {
  const button = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (isFetching || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement !== document.body && document.activeElement !== button.current) return;
    (ready && !isError ? heading.current : button.current)?.focus({ preventScroll: true });
  }, [isFetching, isError, ready, heading]);
  return (
    <button
      part="button"
      type="button"
      className="btn btn-secondary"
      ref={button}
      disabled={isFetching}
      onClick={() => {
        restoreFocus.current = document.activeElement === button.current;
        void refetch();
      }}
    >
      {isFetching ? 'Checking…' : 'Retry'}
    </button>
  );
}
