import { useLayoutEffect, useRef } from 'react';
import toast from 'react-hot-toast';

/** An install form holds answers for one store. If another store takes its place, the form closes instead of sending them there. */
export function useReviewedStore(form: string | undefined, store: string | undefined, onClose: () => void) {
  const reviewed = useRef<{ form: string; store: string }>(undefined);
  useLayoutEffect(() => {
    if (!form) reviewed.current = undefined;
    if (!form || !store) return;
    if (reviewed.current?.form !== form) reviewed.current = { form, store };
    else if (reviewed.current.store !== store) {
      toast.error('The store of this app was replaced by another one. Look at the app again before you install it.');
      onClose();
    }
  });
}
