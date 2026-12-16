import { useSyncExternalStore } from 'react';
import { prefersReducedMotion } from './motion-setting';

export const DESKTOP_WINDOW_QUERY = '(min-width: 1100px) and (min-height: 640px)';

const subscribe = (notify: () => void) => {
  const media = window.matchMedia(DESKTOP_WINDOW_QUERY);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
};
const snapshot = () => window.matchMedia(DESKTOP_WINDOW_QUERY).matches;

export const useDesktopWindows = () => useSyncExternalStore(subscribe, snapshot, () => false);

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
  const themeFrame = element.closest<HTMLElement>('.framework-workspace-projection [data-framework-component="shell.workspace"]');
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
  if (delta) (routeScrollPane(element) ?? themeFrame ?? window).scrollBy({ top: delta, behavior: 'instant' });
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
