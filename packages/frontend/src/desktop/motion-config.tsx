import { MotionConfig } from 'framer-motion';
import type { PropsWithChildren } from 'react';
import { useLook } from '@/modules/themes/active-look';
import { useReducedMotion } from './motion-preferences';

export function OrbisMotionConfig({ children }: PropsWithChildren) {
  const reduced = useReducedMotion();
  const themed = Boolean(useLook()?.theme?.motion);
  return (
    <MotionConfig reducedMotion={reduced ? 'always' : 'user'} skipAnimations={themed}>
      {children}
    </MotionConfig>
  );
}
