import { useLayoutEffect, type RefObject } from 'react';
import type { WindowArea } from '@/desktop/window-geometry';

/** Moves the messages of Orbis to where the theme wants them: into the box around the slot, or to the end of the bar with the tray. */
export function useMessagePlace(slot: RefObject<HTMLElement | null>, corner: boolean, area: WindowArea) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    const put = () => {
      const around = slot.current?.parentElement;
      const box = around?.matches('.theme-shell') ? undefined : around?.getBoundingClientRect();
      const inBox = Boolean(box?.width && box.height);
      const tray = document.querySelector('.theme-shell [part~="tray"]')?.getBoundingClientRect();
      const above = !inBox && (!tray || tray.top > window.innerHeight / 2);
      const { left: x, top: y, width, height } = (inBox && box) || { left: area.x, top: area.y, width: area.width, height: area.height };
      if (!inBox && !corner) return;
      root.dataset.notices = inBox ? 'box' : 'corner';
      const inset = [
        above ? 'auto' : `${y}px`,
        `${window.innerWidth - x - width}px`,
        above ? `${window.innerHeight - y - height}px` : 'auto',
        'auto',
      ];
      root.style.setProperty('--notices-inset', inset.join(' '));
      root.style.setProperty('--notices-width', `${width}px`);
      root.style.setProperty('--notices-height', `${height}px`);
    };
    put();
    window.addEventListener('resize', put);
    return () => {
      window.removeEventListener('resize', put);
      delete root.dataset.notices;
      for (const name of ['inset', 'width', 'height']) root.style.removeProperty(`--notices-${name}`);
    };
  }, [slot, corner, area]);
}
