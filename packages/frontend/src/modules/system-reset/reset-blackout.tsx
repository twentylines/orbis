import { useLayoutEffect, useRef } from 'react';
import './reset-blackout.css';

// The top layer covers both Sentinel's native dialog and the dashboard's portalled wizard.
export function ResetBlackout() {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const cover = ref.current;
    if (!cover) return;
    if (cover.showModal) cover.showModal();
    else cover.open = true;
    return () => cover.close?.();
  }, []);
  return (
    <dialog
      ref={ref}
      part="shutdown"
      className="reset-blackout"
      aria-label="Requesting reset"
      aria-busy="true"
      onCancel={(event) => event.preventDefault()}
    />
  );
}
