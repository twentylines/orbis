import { useSyncExternalStore } from 'react';
import { usePageFrame } from './page-frame';
import { prefersReducedMotion } from './motion-setting';
import { holdPageStill, pageScroller } from './page-scroll';

export const DESKTOP_WINDOW_QUERY = '(min-width: 1100px) and (min-height: 640px)';

const subscribe = (notify: () => void) => {
  const media = window.matchMedia(DESKTOP_WINDOW_QUERY);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
};
const snapshot = () => window.matchMedia(DESKTOP_WINDOW_QUERY).matches;

export const useDesktopWindows = () => {
  const frame = usePageFrame();
  const wide = useSyncExternalStore(subscribe, snapshot, () => false);
  return frame ? frame.wide : wide;
};

// A narrow window has one scrollport below the title. Wide layouts may
// instead give the catalogue and detail panes independent scroll positions.
export function routeScrollPane(element: HTMLElement) {
  const content = element.closest<HTMLElement>('[data-header-internal-scroll] .desktop-window-content');
  return content && /^(auto|scroll)$/.test(getComputedStyle(content).overflowY) ? content : null;
}

export function revealPageFocus(element: HTMLElement) {
  if (!element.closest('#desktop-content') || element.dataset.pageFocusAlign === 'managed') return;
  if (element.dataset.pageFocusAlign === 'start') {
    element.scrollIntoView({ block: 'start', inline: 'nearest', behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
    return;
  }
  element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  const themeFrame = element.closest<HTMLElement>('[data-page-frame], .framework-workspace-projection [data-framework-component="shell.workspace"]');
  const frame = themeFrame?.getBoundingClientRect();
  const systemBarBottom = document.querySelector('.desktop-system-bar')?.getBoundingClientRect().bottom ?? 0;
  const heading = element.closest('.desktop-route-page')?.querySelector<HTMLElement>('.desktop-page-heading');
  const headingBottom =
    heading && !heading.contains(element) && getComputedStyle(heading).position === 'sticky' ? heading.getBoundingClientRect().bottom : 0;
  const top = Math.max(frame?.top ?? systemBarBottom, headingBottom) + 8;
  const bottom = (frame?.bottom ?? document.querySelector('.desktop-dock')?.getBoundingClientRect().top ?? window.innerHeight) - 8;
  const bounds = element.getBoundingClientRect();
  // Nearest scrolling can leave a tall control behind sticky chrome on short screens.
  if (bounds.height > bottom - top) return;
  const delta = bounds.top < top ? bounds.top - top : bounds.bottom > bottom ? bounds.bottom - bottom : 0;
  if (delta) (routeScrollPane(element) ?? themeFrame ?? pageScroller()).scrollBy({ top: delta, behavior: 'instant' });
}

// In-app browsers on iOS can lay fixed elements out against a taller page than
// the one on screen. The bar keeps clear of the largest hidden strip, because
// following browser controls as they move always lags behind them.
const tallestBrowserControls = 160;
const viewportSettleDelay = 150;

export function hiddenViewportBottom(layout: number, visible: { height: number; scale: number }, editing: boolean, current = 0) {
  if (editing || Math.abs(visible.scale - 1) > 0.01) return current;
  const hidden = Math.round(layout - visible.height);
  return hidden > 1 && hidden <= tallestBrowserControls ? Math.max(current, hidden) : current;
}

// Some iOS in-app browsers give the page the whole screen and lay their header
// over it. The page rests either below that header, with its end off screen, or
// underneath it, and a script can only push it under. Both insets together
// always match the header, so the workspace looks the same in either place.
type ViewportInsets = { drop: number; lift: number };
const usualBrowserHeader = 115;
const headerKey = 'orbis-browser-header';

export function coveredViewportInsets(
  layout: number,
  visible: { height: number; scale: number },
  editing: boolean,
  header: number,
  current: ViewportInsets,
): ViewportInsets {
  const hidden = Math.max(0, Math.round(layout - visible.height));
  if (editing || Math.abs(visible.scale - 1) > 0.01 || hidden > tallestBrowserControls) return current;
  return { drop: Math.max(0, header - hidden), lift: hidden };
}

const pageFillsScreen = (root: HTMLElement) =>
  CSS.supports('-webkit-touch-callout', 'none') &&
  !(navigator as Navigator & { standalone?: boolean }).standalone &&
  !window.matchMedia('(display-mode: standalone)').matches &&
  root.clientHeight > root.clientWidth &&
  root.clientHeight >= Math.max(window.screen.width, window.screen.height);

const readHeader = () => {
  try {
    const saved = Number(localStorage.getItem(headerKey));
    return saved > 0 && saved <= tallestBrowserControls ? saved : usualBrowserHeader;
  } catch {
    return usualBrowserHeader;
  }
};
const saveHeader = (height: number) => {
  try {
    localStorage.setItem(headerKey, String(height));
  } catch {
    // Private browsing keeps the usual height.
  }
};

export function watchViewportInsets(root: HTMLElement, changed: () => void) {
  const visible = window.visualViewport;
  if (!visible) return () => undefined;
  let insets: ViewportInsets = { drop: 0, lift: 0 };
  let header = readHeader();
  let size = '';
  let timer: number | undefined;
  let release: (() => void) | undefined;
  const apply = (next: ViewportInsets) => {
    if (next.drop === insets.drop && next.lift === insets.lift) return;
    insets = next;
    for (const [property, value] of [
      ['--orbis-viewport-drop', next.drop],
      ['--orbis-viewport-lift', next.lift],
    ] as const) {
      if (value) root.style.setProperty(property, `${value}px`);
      else root.style.removeProperty(property);
    }
    if (next.drop || next.lift) release ??= holdPageStill();
    else {
      release?.();
      release = undefined;
    }
    changed();
  };
  const measure = () => {
    const active = document.activeElement;
    const editing = active instanceof HTMLElement && active.matches('input, textarea, select, [contenteditable="true"]');
    const nextSize = `${root.clientWidth}x${root.clientHeight}`;
    const current = nextSize === size ? insets : { drop: 0, lift: 0 };
    size = nextSize;
    if (!pageFillsScreen(root)) {
      apply({ drop: 0, lift: hiddenViewportBottom(root.clientHeight, visible, editing, current.lift) });
      return;
    }
    const next = coveredViewportInsets(root.clientHeight, visible, editing, header, current);
    if (next.lift > header) {
      header = next.lift;
      saveHeader(header);
    }
    apply(next);
  };
  // The keyboard passes through the same heights as browser controls.
  const settle = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(measure, viewportSettleDelay);
  };
  const resize = () => {
    if (pageFillsScreen(root)) measure();
    settle();
  };
  measure();
  visible.addEventListener('resize', resize);
  window.addEventListener('pageshow', settle);
  return () => {
    window.clearTimeout(timer);
    visible.removeEventListener('resize', resize);
    window.removeEventListener('pageshow', settle);
    release?.();
    root.style.removeProperty('--orbis-viewport-drop');
    root.style.removeProperty('--orbis-viewport-lift');
  };
}

// Some desktop browsers temporarily resize a background tab to include the
// address bar. Keep the last visible layout through that toolbar animation.
// Real window resizes, zoom and touch viewport changes must remain responsive.
export function watchTabViewport(shell: HTMLElement) {
  const desktop = window.matchMedia('(hover: hover) and (pointer: fine)');
  let width = innerWidth;
  let height = innerHeight;
  let settling = false;
  let timer: number | undefined;
  const release = () => {
    window.clearTimeout(timer);
    settling = false;
    shell.style.removeProperty('--orbis-tab-height');
    width = innerWidth;
    height = innerHeight;
  };
  const resize = () => {
    if (!settling || !desktop.matches || width !== innerWidth || Math.abs(innerHeight - height) > 96) release();
  };
  const visibility = () => {
    if (!desktop.matches) return;
    window.clearTimeout(timer);
    if (document.visibilityState === 'hidden') {
      settling = true;
      shell.style.setProperty('--orbis-tab-height', `${height}px`);
    } else if (settling) {
      resize();
      if (settling) timer = window.setTimeout(release, 350);
    }
  };
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('resize', resize);
  return () => {
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('resize', resize);
    release();
  };
}
