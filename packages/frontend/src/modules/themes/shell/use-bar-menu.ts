import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

const gap = 4;
/** Above a bar at the bottom, below one at the top, and always inside the screen. */
export function menuPlace(
  trigger: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  menu: { width: number },
  view: { width: number; height: number },
) {
  const above = trigger.top > view.height / 2;
  return {
    left: Math.max(0, Math.min(trigger.left, view.width - menu.width)),
    ...(above ? { bottom: view.height - trigger.top } : { top: trigger.bottom }),
    maxHeight: (above ? trigger.top : view.height - trigger.bottom) - gap,
  };
}

/** Holds a menu at the button of a bar that opened it, moves the keyboard into it, and closes it with a press outside. */
export function useBarMenu(menu: RefObject<HTMLElement | null>, trigger: RefObject<HTMLElement | null>, first: string, close: () => void) {
  const [place, setPlace] = useState<ReturnType<typeof menuPlace>>();
  const leave = useRef(close);
  leave.current = close;
  useLayoutEffect(() => {
    const element = menu.current;
    const bar = trigger.current;
    if (!element || !bar) return;
    const put = () => {
      const { left, right } = bar.getBoundingClientRect();
      const { top, bottom } = (bar.closest('[part~="taskbar"]') ?? bar).getBoundingClientRect();
      setPlace(menuPlace({ left, right, top, bottom }, { width: element.offsetWidth }, { width: window.innerWidth, height: window.innerHeight }));
    };
    put();
    const observer = new ResizeObserver(put);
    observer.observe(element);
    window.addEventListener('resize', put);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', put);
    };
  }, [menu, trigger]);
  useEffect(() => {
    menu.current?.querySelector<HTMLElement>(first)?.focus({ preventScroll: true });
    const outside = ({ target }: PointerEvent) => {
      if (target instanceof Node && !menu.current?.contains(target) && !trigger.current?.contains(target)) leave.current();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [menu, trigger, first]);
  return place ?? { opacity: 0 };
}
