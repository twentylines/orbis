import { MotionConfig } from 'framer-motion';
import type { PropsWithChildren } from 'react';
import { useReducedMotion } from './motion-preferences';

export function OrbisMotionConfig({ children }: PropsWithChildren) {
  const reduced = useReducedMotion();
  return <MotionConfig reducedMotion={reduced ? 'always' : 'user'}>{children}</MotionConfig>;
}
