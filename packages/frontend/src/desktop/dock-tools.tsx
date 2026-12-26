import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { createDockOffers } from './dock-offers';

const slots = createDockOffers<{ element: HTMLElement }>();
const users = createDockOffers<object>();

/** Whether a page has put its own controls in the place of the navigation. */
export const useDockInUse = () => users.useLatest() !== null;

/** Where the menu bar takes them. Any bar that renders this and makes room while it is in use can carry them. */
export function DockToolSlot() {
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => (slot.current ? slots.lend({ element: slot.current }) : undefined), []);
  return <div ref={slot} className="desktop-dock-tools" />;
}

/** Controls of a page in the menu bar. The one with `data-main` gets the mark of the bar. Without a bar they stand in `aside`. */
export function DockTools({ children, aside }: { children: ReactNode; aside: (tools: ReactNode) => ReactNode }) {
  const slot = slots.useLatest();
  const docked = slot !== null;
  useLayoutEffect(() => (docked ? users.lend({}) : undefined), [docked]);
  return slot ? createPortal(children, slot.element) : aside(children);
}
