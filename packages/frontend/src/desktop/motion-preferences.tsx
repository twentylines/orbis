import { MotionConfig } from 'framer-motion';
import { createContext, useContext, useSyncExternalStore, type PropsWithChildren } from 'react';

const ReducedMotion = createContext(false);

export function MotionPreferences({ reduced, children }: PropsWithChildren<{ reduced: boolean }>) {
  return (
    <ReducedMotion.Provider value={reduced}>
      <MotionConfig reducedMotion={reduced ? 'always' : 'user'}>{children}</MotionConfig>
    </ReducedMotion.Provider>
  );
}

function mediaPreference(condition: string) {
  let list: MediaQueryList | undefined;
  const query = () => {
    try {
      if (!list && typeof matchMedia === 'function') list = matchMedia(condition);
      return list;
    } catch {
      return null;
    }
  };
  const subscribe = (change: () => void) => {
    const media = query();
    media?.addEventListener?.('change', change);
    return () => media?.removeEventListener?.('change', change);
  };
  return { subscribe, read: () => query()?.matches ?? false };
}

const motion = mediaPreference('(prefers-reduced-motion: reduce)');
const transparency = mediaPreference('(prefers-reduced-transparency: reduce)');
const serverDefault = () => false;

export function useReducedMotion() {
  const system = useSyncExternalStore(motion.subscribe, motion.read, serverDefault);
  return useContext(ReducedMotion) || system;
}

export function useReducedTransparency() {
  return useSyncExternalStore(transparency.subscribe, transparency.read, serverDefault);
}
