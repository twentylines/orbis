import './memory-lane-entry.css';
import { Suspense, lazy, useRef, useState } from 'react';
import type { LaneSource } from './lane-source';

const MemoryLane = lazy(() => import('./memory-lane'));

/** Opens Memory Lane, and gives the focus back to whatever opened it. */
export function useMemoryLaneOpener(source: LaneSource) {
  const [open, setOpen] = useState<{ app: string | null; moment: string | null } | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const close = () => {
    setOpen(null);
    const element = trigger.current;
    window.requestAnimationFrame(() => {
      if (element?.isConnected) element.focus({ preventScroll: true });
    });
  };
  return {
    open: (app: string | null = null, from?: HTMLElement | null, moment: string | null = null) => {
      trigger.current = from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      setOpen({ app, moment });
    },
    lane: open ? (
      <Suspense fallback={null}>
        <MemoryLane source={source} app={open.app} moment={open.moment} onClose={close} />
      </Suspense>
    ) : null,
  };
}
