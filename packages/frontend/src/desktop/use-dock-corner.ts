import { useEffect, type RefObject } from 'react';
import { closeDockMenuOutside } from './dock-outside';

// An open corner menu closes on a choice, Escape, or any other use of the page.
export function useDockCorner(dock: RefObject<HTMLElement | null>, open: boolean, collapse: () => void) {
  useEffect(() => {
    const nav = dock.current;
    if (!open || !nav) return;
    const menu = closeDockMenuOutside(nav, collapse);
    nav.addEventListener(
      'click',
      (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (event.target instanceof Element && event.target.closest('.desktop-dock-item')) collapse();
      },
      { signal: menu.signal },
    );
    return () => menu.abort();
  }, [dock, open, collapse]);
}
