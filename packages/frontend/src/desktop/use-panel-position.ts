import { useLayoutEffect, useRef, useState } from 'react';

type PanelPosition = { left: number; top: number };

export function panelPosition(anchor: { left: number; right: number; bottom: number }, width: number, viewportWidth: number) {
  return { left: Math.max(16, Math.min((anchor.left + anchor.right - width) / 2, viewportWidth - width - 16)), top: anchor.bottom + 8 };
}

/** Where a panel is fixed, and what it leaves of the height of the screen. A trigger in a bar at the bottom has its panel above it. */
export function panelPlace({ left, top }: PanelPosition, triggerTop: number, viewportHeight: number) {
  if (triggerTop <= viewportHeight / 2) return { style: { left, top }, taken: top };
  const bottom = viewportHeight - triggerTop + 8;
  return { style: { left, bottom }, taken: bottom };
}

/** Keeps an open panel beside its trigger while either of them, the window or a scroller moves. */
export function usePanelPosition(
  open: boolean,
  place: (trigger: DOMRect, panelWidth: number, viewportWidth: number) => PanelPosition = panelPosition,
) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const placement = useRef(place);
  placement.current = place;
  const [position, setPosition] = useState<ReturnType<typeof panelPlace>>({ style: { left: 16, top: 72 }, taken: 72 });
  useLayoutEffect(() => {
    if (!open || !panel) return;
    const measure = () => {
      if (!trigger.current) return;
      const anchor = trigger.current.getBoundingClientRect();
      const next = panelPlace(placement.current(anchor, panel.offsetWidth, window.innerWidth), anchor.top, window.innerHeight);
      setPosition((previous) =>
        previous.style.left === next.style.left && previous.taken === next.taken && 'top' in previous.style === 'top' in next.style ? previous : next,
      );
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && panel.contains(event.target)) return;
      measure();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    if (trigger.current) observer.observe(trigger.current);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, panel]);
  return { trigger, panel: setPanel, position };
}
