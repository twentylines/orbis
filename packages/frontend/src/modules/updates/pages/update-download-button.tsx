import { useReducedMotion } from '@/desktop/motion-preferences';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import type { ComponentPropsWithRef } from 'react';

type Props = ComponentPropsWithRef<'button'> & { busy: boolean; available?: boolean; 'aria-label': string };

export function UpdateDownloadButton({ available = true, ...props }: Props) {
  return <AnimatePresence initial={false}>{available && <Control {...props} />}</AnimatePresence>;
}

function Control({ busy, ref, ...props }: Props) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      inert={!useIsPresent()}
      className="update-download"
      exit={{ opacity: 0, scale: reduced ? 1 : 0.52 }}
      transition={{ duration: reduced ? 0 : 0.22 }}
    >
      <button part="button" ref={ref} type="button" aria-busy={busy} {...props}>
        <svg
          part="button.icon"
          width="26"
          height="26"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path className="update-shaft" d="M12 4v11" />
          <path className="update-tip" d="m7 10 5 5 5-5" />
          <circle cx="12" cy="12" r="8" pathLength="100" />
        </svg>
      </button>
    </motion.div>
  );
}
