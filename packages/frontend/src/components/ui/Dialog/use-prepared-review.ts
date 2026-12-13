import { useLayoutEffect, useState, type RefObject } from 'react';

// Keep the opening gesture cancellable while the first review is being read.
// Once visible, a background refresh must never dismiss or replay the dialog.
export function usePreparedReview(open: boolean, ready: boolean, anchor: RefObject<HTMLElement | null>, close: () => void) {
  const [shown, setShown] = useState(false);
  useLayoutEffect(() => {
    if (!open || ready) {
      setShown(open);
      return;
    }
    if (shown) return;
    const button = anchor.current;
    button?.setAttribute('data-preparing-review', '');
    button?.setAttribute('aria-busy', 'true');
    const cancel = (event: KeyboardEvent | PointerEvent | FocusEvent) => {
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !button?.contains(event.target as Node)) close();
    };
    document.addEventListener('keydown', cancel, true);
    document.addEventListener('pointerdown', cancel, true);
    document.addEventListener('focusin', cancel, true);
    return () => {
      button?.removeAttribute('data-preparing-review');
      button?.removeAttribute('aria-busy');
      document.removeEventListener('keydown', cancel, true);
      document.removeEventListener('pointerdown', cancel, true);
      document.removeEventListener('focusin', cancel, true);
    };
  }, [open, ready, anchor, close, shown]);
  return open && (shown || ready);
}
