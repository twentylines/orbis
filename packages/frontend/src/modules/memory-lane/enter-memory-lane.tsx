import './memory-lane-entry.css';
import { Suspense, lazy, useRef, useState } from 'react';
import { Button, type ButtonProps } from '@/components/ui/Button';
import type { LaneSource } from './lane-source';
import { MemoryLaneTile } from './memory-lane-icon';
import { MEMORY_LANE } from './memory-lane-name';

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

export function EnterMemoryLane({
  source,
  app = null,
  ...props
}: { source: LaneSource; app?: string | null } & Omit<ButtonProps, 'onClick' | 'children'>) {
  const { open, lane } = useMemoryLaneOpener(source);
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="ml-enter"
        data-ml-enter=""
        disabled={!source.history}
        onClick={(event) => open(app, event.currentTarget)}
        {...props}
      >
        <MemoryLaneTile size={18} />
        <span>Enter {MEMORY_LANE}</span>
      </Button>
      {lane}
    </>
  );
}
