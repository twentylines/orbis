import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import type { PropsWithChildren } from 'react';
import { OrbisMotionConfig } from '@/desktop/motion-config';
import { useReducedMotion } from '@/desktop/motion-preferences';
import './SlidePages.css';

export const slideDuration = 380;
export const slideEase = [0.22, 0.78, 0.22, 1] as const;

// Clip the slower page at the moving edge of the foreground page.
const behind = { x: '-30%', clipPath: 'inset(0 70% 0 0)', opacity: 0.3 };
const ahead = { x: '100%', clipPath: 'inset(0 0% 0 0)', opacity: 1 };
const slide = {
  enter: (forward: boolean) => (forward ? ahead : behind),
  center: { ...ahead, x: '0%' },
  exit: (forward: boolean) => (forward ? behind : ahead),
};

function Page({ children }: PropsWithChildren) {
  const present = useIsPresent();
  return (
    <div inert={!present} aria-hidden={!present}>
      {children}
    </div>
  );
}

export function SlidePages({ step, forward, children }: PropsWithChildren<{ step: number; forward: boolean }>) {
  const reduced = useReducedMotion();
  return (
    <OrbisMotionConfig>
      <div className="orbis-slide-pages">
        <AnimatePresence initial={false} mode="popLayout" custom={forward}>
          <motion.div
            key={step}
            data-slide-step={step}
            variants={slide}
            custom={forward}
            initial="enter"
            animate="center"
            exit="exit"
            transition={{ duration: reduced ? 0 : slideDuration / 1000, ease: slideEase }}
          >
            <Page>{children}</Page>
          </motion.div>
        </AnimatePresence>
      </div>
    </OrbisMotionConfig>
  );
}
