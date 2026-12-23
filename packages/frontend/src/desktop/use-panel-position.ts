import { useLayoutEffect, useRef, useState } from 'react';

type PanelPosition = { left: number; top: number };

export function panelPosition(anchor: { left: number; right: number; bottom: number }, width: number, viewportWidth: number) {
  return { left: Math.max(16, Math.min((anchor.left + anchor.right - width) / 2, viewportWidth - width - 16)), top: anchor.bottom + 8 };
}

/** Keeps an open panel under its trigger while either of them, the window or a scroller moves. */
export function usePanelPosition(
  open: boolean,
  place: (trigger: DOMRect, panelWidth: number, viewportWidth: number) => PanelPosition = panelPosition,
) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const placement = useRef(place);
  placement.current = place;
  const [position, setPosition] = useState<PanelPosition>({ left: 16, top: 72 });
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      if (!trigger.current || !panel.current) return;
      const next = placement.current(trigger.current.getBoundingClientRect(), panel.current.offsetWidth, window.innerWidth);
      setPosition((previous) => (previous.left === next.left && previous.top === next.top ? previous : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (panel.current) observer.observe(panel.current);
    if (trigger.current) observer.observe(trigger.current);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [open]);
  return { trigger, panel, position };
}
