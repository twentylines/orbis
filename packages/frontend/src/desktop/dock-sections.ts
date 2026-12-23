import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';

import { useDockPhone } from './dock-back';
import { createDockOffers } from './dock-offers';
import { closeDockMenuOutside } from './dock-outside';

export type DockSection = { id: string; label: string; disabled?: boolean };
export type DockSections = { path: string; label: string; items: readonly DockSection[]; current: string; choose: (id: string) => void };

const offers = createDockOffers<DockSections>();

// A page lends its own sections to the menu bar for as long as it is open.
export function useDockSections(offer: DockSections | null) {
  const latest = useRef(offer);
  latest.current = offer;
  const signature = offer && JSON.stringify([offer.path, offer.label, offer.current, offer.items]);
  useLayoutEffect(() => {
    const value = latest.current;
    if (!signature || !value) return;
    return offers.lend({ ...value, choose: (id) => latest.current?.choose(id) });
  }, [signature]);
}

const leaveDelay = 450;

export function useDockSectionMenu(dock: RefObject<HTMLElement | null>, path: string | undefined, collapsed: boolean) {
  const offered = offers.useLatest();
  const phone = useDockPhone();
  // Wide windows already keep every section in view beside the page.
  const sections = phone && offered?.path === path ? offered : null;
  const [openPath, setOpenPath] = useState<string | null>(null);
  const open = sections !== null && openPath === sections.path && !collapsed;
  const byKeyboard = useRef(false);
  const available = sections?.path ?? null;
  const setOpen = useCallback(
    (next: boolean, keyboard = false) => {
      byKeyboard.current = keyboard;
      setOpenPath(next ? available : null);
    },
    [available],
  );
  useEffect(() => {
    if (!open) return;
    const nav = dock.current;
    if (!nav) return;
    const close = () => setOpenPath(null);
    const section = nav.querySelector<HTMLElement>('.desktop-dock-section[aria-current]');
    const list = section?.closest('.desktop-dock-sections');
    if (section && list) {
      const [row, view] = [section.getBoundingClientRect(), list.getBoundingClientRect()];
      list.scrollTop += row.top - view.top - (view.height - row.height) / 2;
    }
    if (byKeyboard.current) section?.focus({ preventScroll: true });
    let timer: number | undefined;
    const stay = () => window.clearTimeout(timer);
    const menu = closeDockMenuOutside(nav, close, () => {
      if (nav.contains(document.activeElement)) nav.querySelector<HTMLElement>('.desktop-dock-item[aria-expanded]')?.focus({ preventScroll: true });
    });
    nav.addEventListener(
      'pointerleave',
      (event) => {
        stay();
        if (event.pointerType !== 'mouse') return;
        timer = window.setTimeout(() => {
          // A passing mouse must not take the menu away from the keyboard.
          if (!nav.querySelector('.desktop-dock-sheet')?.contains(document.activeElement)) close();
        }, leaveDelay);
      },
      { signal: menu.signal },
    );
    nav.addEventListener('pointerover', stay, { signal: menu.signal });
    return () => {
      stay();
      menu.abort();
    };
  }, [open, dock]);
  useEffect(() => {
    if (collapsed) setOpenPath(null);
  }, [collapsed]);
  return useMemo(() => ({ sections, open, setOpen }), [sections, open, setOpen]);
}
