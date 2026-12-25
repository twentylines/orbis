import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { OrbisMotionConfig } from '@/desktop/motion-config';
import { useReducedMotion } from '@/desktop/motion-preferences';
import type { PropsWithChildren, RefObject } from 'react';
import { createPortal } from 'react-dom';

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

export function CoreInstallChoicesPortal({
  slot,
  open,
  title,
  detail,
  disabled,
  dismiss,
  cancel,
  submit,
  onExitComplete,
}: {
  slot: HTMLDivElement;
  open: boolean;
  title: string;
  detail: React.ReactNode;
  disabled: boolean;
  dismiss: RefObject<HTMLButtonElement | null>;
  cancel: () => void;
  submit: () => void;
  onExitComplete: () => void;
}) {
  return createPortal(
    <OrbisMotionConfig>
      <AnimatePresence onExitComplete={onExitComplete}>
        {open ? (
          <InstallChoices>
            <fieldset
              part="notice"
              className="core-install-inline"
              aria-label={title}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  cancel();
                }
              }}
            >
              <strong part="notice.title">{title}</strong>
              {detail}
              <div>
                <button part="button" type="button" ref={dismiss} onClick={cancel}>
                  Cancel
                </button>
                <button part="button" type="button" disabled={disabled} onClick={submit}>
                  Update
                </button>
              </div>
            </fieldset>
          </InstallChoices>
        ) : null}
      </AnimatePresence>
    </OrbisMotionConfig>,
    slot,
  );
}
