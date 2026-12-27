import { IconApps, IconArrowLeft, IconArrowUp, IconX } from '@tabler/icons-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useDockBackEntry } from './dock-back';
import type { DockSections } from './dock-sections';
import { createDockCorner } from './dock-corner-motion';
import { createDockMotion } from './dock-motion';
import type { DockMotionOptions, DockMotionState } from './dock-stage';
import { DockToolSlot } from './dock-tools';
import { prefersReducedMotion } from './motion-setting';
import './dock.css';

export function dockNavigationFocusTarget() {
  return (
    document.querySelector<HTMLElement>('.desktop-dock[data-scroll-collapsed] .desktop-dock-reveal') ??
    document.querySelector<HTMLElement>('.desktop-dock-item[aria-current="page"]') ??
    document.querySelector<HTMLElement>('.desktop-dock-item')
  );
}

export function DockContent({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <span className="desktop-dock-content">
      <span className="desktop-dock-icon">{icon}</span>
      <span className="desktop-dock-label">{label}</span>
    </span>
  );
}

// The bar, Scroll to top, open apps and Back.
const glassLayers = ['bar', 'top', 'tray', 'back'];

export function DockGlass({ one = false }: { one?: boolean }) {
  return (
    <>
      {[...glassLayers, ...(one ? ['bud'] : [])].map((layer) => (
        <div key={layer} className="desktop-dock-glass" aria-hidden="true" hidden />
      ))}
      {one ? <div className="desktop-dock-neck" aria-hidden="true" hidden /> : null}
    </>
  );
}

export type DockAction = { id: string; label: string; icon: ReactNode; run: () => void };
const budAway = 170;

/** The one thing to do on the open page. It goes back into the bar before the one of the next page comes out. */
export function useDockBud(wanted: DockAction | null) {
  const [shown, setShown] = useState<DockAction | null>(wanted);
  const [isOut, setOut] = useState(wanted !== null);
  const id = wanted?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Another page brings another action, not another render.
  useEffect(() => {
    if (shown?.id === id) return setOut(id !== undefined);
    setOut(false);
    const timer = window.setTimeout(
      () => {
        setShown(wanted);
        setOut(wanted !== null);
      },
      shown ? budAway : 0,
    );
    return () => window.clearTimeout(timer);
  }, [id]);
  return { id: isOut ? shown?.id : undefined, shown: shown?.id === id ? wanted : shown };
}

export function DockBud({ action, isOut }: { action: DockAction | null; isOut: boolean }) {
  return (
    <button type="button" className="desktop-dock-bud" data-out={isOut || undefined} inert={!isOut} onClick={() => action?.run()}>
      {action ? <DockContent icon={action.icon} label={action.label} /> : null}
    </button>
  );
}

export function DockBack() {
  const entry = useDockBackEntry();
  const button = useRef<HTMLButtonElement>(null);
  const label = useRef('Back');
  if (entry) label.current = entry.label;
  useLayoutEffect(() => {
    if (!entry && document.activeElement === button.current) dockNavigationFocusTarget()?.focus({ preventScroll: true });
  }, [entry]);
  return (
    <button
      ref={button}
      type="button"
      className="desktop-dock-back"
      aria-label={label.current}
      aria-hidden={!entry || undefined}
      tabIndex={entry ? 0 : -1}
      onClick={() => entry?.run()}
    >
      <IconArrowLeft size={20} stroke={2} aria-hidden="true" />
    </button>
  );
}

function DockSectionSheet({ sections, open, onChoose }: { sections: DockSections | null; open: boolean; onChoose: () => void }) {
  // A closing sheet keeps the page it was showing.
  const shown = useRef(sections);
  if (open || sections?.path === shown.current?.path) shown.current = sections;
  const page = shown.current;
  return (
    <div className="desktop-dock-sheet" inert={!open || undefined}>
      <fieldset className="desktop-dock-sections" aria-label={page ? `${page.label} sections` : undefined}>
        {page?.items.map((item) => (
          <button
            key={item.id}
            type="button"
            className="desktop-dock-section"
            disabled={item.disabled}
            aria-current={item.id === page.current ? 'true' : undefined}
            onClick={(event) => {
              onChoose();
              if (!event.detail) dockNavigationFocusTarget()?.focus({ preventScroll: true });
              if (item.id !== page.current) page.choose(item.id);
            }}
          >
            {item.label}
          </button>
        ))}
      </fieldset>
    </div>
  );
}

export function DockMain({
  inert,
  links,
  sections,
  open,
  onChoose,
  spark,
}: {
  /** A page was chosen, so light runs round the bar once. */
  spark?: string;
  inert: boolean;
  links: ReactNode;
  sections: DockSections | null;
  open: boolean;
  onChoose: () => void;
}) {
  return (
    <div className="desktop-dock-main" inert={inert || undefined}>
      <span className="desktop-dock-tile" aria-hidden="true" />
      {links}
      <span className="desktop-dock-menu" aria-hidden="true">
        <DockContent icon={<IconApps size={20} stroke={1.8} />} label="Menu" />
      </span>
      <DockSectionSheet sections={sections} open={open} onChoose={onChoose} />
      <svg className="desktop-dock-scroll-ring" aria-hidden="true" focusable="false">
        <path className="desktop-dock-track" />
        <path className="desktop-dock-progress" pathLength="1" />
        <circle className="desktop-dock-orbit" />
        <circle className="desktop-dock-moon" />
      </svg>
      <DockToolSlot />
      {spark ? <span key={spark} className="desktop-dock-spark" aria-hidden="true" /> : null}
    </div>
  );
}

export function useDockMotion(
  dock: RefObject<HTMLElement | null>,
  enabled: boolean,
  corner: boolean,
  state: DockMotionState,
  options: DockMotionOptions,
) {
  const motion = useRef<ReturnType<typeof createDockMotion | typeof createDockCorner> | null>(null);
  const latest = useRef({ state, options });
  latest.current = { state, options };
  const style = useRef<boolean>(undefined);
  useLayoutEffect(() => {
    if (!enabled || !dock.current) return;
    const controller = (corner ? createDockCorner : createDockMotion)(dock.current, {
      onHot: (index) => latest.current.options.onHot(index),
      expand: () => latest.current.options.expand(),
      onSections: (open) => latest.current.options.onSections(open),
    });
    controller.start(latest.current.state);
    // The other style of bar takes over, so it comes up instead of jumping into place.
    if (style.current !== undefined && style.current !== corner && !prefersReducedMotion())
      dock.current.animate?.([{ transform: 'translateY(140%)' }, { transform: 'none' }], { duration: 460, easing: 'cubic-bezier(0.2, 1.3, 0.4, 1)' });
    style.current = corner;
    motion.current = controller;
    return () => {
      motion.current = null;
      controller.dispose();
    };
  }, [dock, enabled, corner]);
  const { selected, collapsed, scrollTop, iconOnly, back, sections, open, tools, bud } = state;
  useLayoutEffect(() => {
    motion.current?.update({ selected, collapsed, scrollTop, iconOnly, back, sections, open, tools, bud });
  }, [selected, collapsed, scrollTop, iconOnly, back, sections, open, tools, bud]);
}

const openGuard = 400;

export function DockScrollReveal({
  collapsed,
  canScrollToTop,
  expand,
  collapse,
  scrollToTop,
  corner,
}: {
  collapsed: boolean;
  canScrollToTop: boolean;
  expand: () => void;
  collapse?: () => void;
  scrollToTop: () => void;
  // The corner button keeps its place while its menu is open.
  corner?: ReactNode;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const topButton = useRef<HTMLButtonElement>(null);
  const tucked = Boolean(corner);
  const openedAt = useRef(0);
  const byKeyboard = useRef(false);
  useLayoutEffect(() => {
    if (!tucked) return;
    const active = document.activeElement;
    const page = button.current?.parentElement?.querySelector<HTMLElement>('.desktop-dock-main');
    if (!collapsed) {
      openedAt.current = performance.now();
      if (byKeyboard.current) dockNavigationFocusTarget()?.focus({ preventScroll: true });
    } else if (page?.contains(active)) button.current?.focus({ preventScroll: true });
    byKeyboard.current = false;
  }, [collapsed, tucked]);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if ((!tucked && !collapsed && active === button.current) || (!canScrollToTop && active === topButton.current))
      dockNavigationFocusTarget()?.focus({ preventScroll: true });
  }, [collapsed, canScrollToTop, tucked]);
  return (
    <>
      <button
        ref={topButton}
        type="button"
        className="desktop-dock-scroll-top"
        aria-label="Scroll to top"
        aria-hidden={!canScrollToTop || undefined}
        tabIndex={canScrollToTop ? 0 : -1}
        onClick={scrollToTop}
      >
        <IconArrowUp size={20} stroke={2} aria-hidden="true" />
      </button>
      <button
        ref={button}
        type="button"
        className="desktop-dock-reveal"
        aria-label={corner && !collapsed ? 'Hide navigation' : 'Show navigation'}
        aria-expanded={!collapsed}
        aria-hidden={(!corner && !collapsed) || undefined}
        tabIndex={corner || collapsed ? 0 : -1}
        onFocus={(event) => {
          if (corner) return;
          // Returning focus from the disappearing arrow must not unfold navigation.
          if (event.relatedTarget !== topButton.current) expand();
        }}
        onClick={(event) => {
          byKeyboard.current = !event.detail;
          if (!corner || collapsed) expand();
          // A pointer that opened the menu by arriving must not close it by pressing.
          else if (!event.detail || performance.now() - openedAt.current > openGuard) collapse?.();
        }}
      >
        {corner ? (
          <>
            <span className="desktop-dock-corner-icon">{corner}</span>
            <IconX className="desktop-dock-corner-close" size={22} stroke={2} aria-hidden="true" />
          </>
        ) : null}
      </button>
    </>
  );
}
