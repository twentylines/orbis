import { useLayoutEffect, type RefObject } from 'react';
import { roomBetweenBars, themeBars } from './bar-room';
import { revealPageFocus, watchTabViewport, watchViewportInsets } from './window-viewport';

const names = [
  '--orbis-dock-height',
  '--orbis-dock-room',
  '--orbis-bar-bottom',
  '--orbis-side-top',
  '--orbis-side-left',
  '--orbis-side-right',
] as const;

/** Pages begin below the top bar and end above the menu. The bars of a theme can also stand at the sides. */
export function useBarRoom(desktop: RefObject<HTMLElement | null>, enabled: boolean, bars: string) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: Other bars are other elements.
  useLayoutEffect(() => {
    const shell = desktop.current;
    if (!enabled || !shell) return;
    const root = document.documentElement;
    const dock = shell.querySelector<HTMLElement>('.desktop-dock');
    const bar = shell.querySelector<HTMLElement>('.desktop-system-bar');
    const own = [...shell.querySelectorAll<HTMLElement>(themeBars)];
    const stopWatching = watchTabViewport(shell);
    const before = names.map((name) => root.style.getPropertyValue(name));
    const known = new Map<string, number>();
    let viewport = '';
    const measure = (height = dock?.offsetHeight ?? 0) => {
      const room = own.length ? roomBetweenBars(null, themeBars) : undefined;
      const below = room ? Math.round(window.innerHeight - room.bottom) : 0;
      const top = room ? Math.ceil(room.top) : 0;
      const barBottom = bar?.offsetHeight ? Math.ceil(Number.parseFloat(getComputedStyle(bar).top) + bar.offsetHeight) : 0;
      const next = new Map<(typeof names)[number], number>();
      if (dock) {
        if (height) next.set('--orbis-dock-height', Math.round(height));
      } else {
        const gap = Number.parseFloat(getComputedStyle(root).getPropertyValue('--orbis-chrome-gap')) || 24;
        next.set('--orbis-dock-height', Math.max(0, below - gap));
        next.set('--orbis-dock-room', below + gap);
      }
      if (bar) {
        if (barBottom) next.set('--orbis-bar-bottom', Math.max(barBottom, top));
      } else {
        next.set('--orbis-bar-bottom', top);
        next.set('--orbis-side-top', top);
      }
      if (room) {
        next.set('--orbis-side-left', Math.round(room.left));
        next.set('--orbis-side-right', Math.round(window.innerWidth - room.right));
      }
      const changed = [...next].filter(([name, value]) => known.get(name) !== value);
      const size = `${innerWidth}x${innerHeight}`;
      if (!changed.length && size === viewport) return;
      viewport = size;
      for (const [name, value] of changed) {
        known.set(name, value);
        root.style.setProperty(name, `${value}px`);
      }
      const active = document.activeElement;
      if (!shell.style.getPropertyValue('--orbis-tab-height') && active instanceof HTMLElement && active.matches('#desktop-content :focus-visible')) {
        const bounds = active.getBoundingClientRect();
        if (bounds.bottom > 0 && bounds.top < innerHeight) revealPageFocus(active);
      }
    };
    const stopFollowing = watchViewportInsets(root, () => measure());
    measure();
    let frame = 0;
    let observedHeight: number | undefined;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const height = observedHeight;
        observedHeight = undefined;
        measure(height);
      });
    };
    const observer = new ResizeObserver((entries) => {
      const entry = dock && entries.find(({ target }) => target === dock);
      if (entry) observedHeight = entry.borderBoxSize?.[0]?.blockSize;
      schedule();
    });
    for (const element of [dock, bar, ...own]) if (element) observer.observe(element, { box: 'border-box' });
    window.addEventListener('resize', schedule);
    // A theme can move its bars for another page or once its pictures are there.
    if (own.length) shell.addEventListener('transitionend', schedule);
    const pages = own.length ? new MutationObserver(schedule) : undefined;
    pages?.observe(root, { attributeFilter: ['data-page', 'data-desktop-mode', 'data-theme-scheme'] });
    return () => {
      stopWatching();
      stopFollowing();
      observer.disconnect();
      pages?.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      shell.removeEventListener('transitionend', schedule);
      for (const [index, name] of names.entries()) {
        if (before[index]) root.style.setProperty(name, before[index]);
        else root.style.removeProperty(name);
      }
    };
  }, [desktop, enabled, bars]);
}
