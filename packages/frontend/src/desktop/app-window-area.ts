import { useLayoutEffect, useState } from 'react';
import { pageScroller } from './page-scroll';
import { horizontalWindowArea, type WindowArea } from './window-geometry';

const sameArea = (left: WindowArea, right: WindowArea) =>
  left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;

export function useAppWindowArea() {
  const [area, setArea] = useState<WindowArea>({ x: 24, y: 104, width: 1000, height: 600 });
  useLayoutEffect(() => {
    const measure = () => {
      const slot = document.querySelector<HTMLElement>('[data-window-area]');
      if (slot) {
        const { left, top, width, height } = slot.getBoundingClientRect();
        const next = { x: Math.round(left), y: Math.round(top), width: Math.max(1, Math.floor(width)), height: Math.max(1, Math.floor(height)) };
        return setArea((previous) => (sameArea(previous, next) ? previous : next));
      }
      const bar = document.querySelector<HTMLElement>('.desktop-system-bar');
      const dock = document.querySelector<HTMLElement>('.desktop-dock');
      // Layout dimensions exclude the entrance transforms on the system bar and dock.
      const main = document.querySelector<HTMLElement>('.desktop-main');
      const inset = main ? Number.parseFloat(getComputedStyle(main).paddingLeft) : 24;
      const { x, width } = horizontalWindowArea(innerWidth, Number.isFinite(inset) ? inset : 24);
      const barTop = bar ? Math.max(Number.parseFloat(getComputedStyle(bar).top) || 0, bar.offsetTop - pageScroller().scrollTop) : 24;
      const y = Math.round(barTop + (bar?.offsetHeight ?? 64) + 12);
      const dockTop = dock ? innerHeight - (Number.parseFloat(getComputedStyle(dock).bottom) || 20) - dock.offsetHeight : innerHeight - 100;
      const next = { x, y, width, height: Math.max(1, Math.round(dockTop - y - 12)) };
      setArea((previous) => (sameArea(previous, next) ? previous : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const element of document.querySelectorAll('.desktop-system-bar,.desktop-dock,[data-window-area]')) observer.observe(element);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);
  return area;
}
