import { pageScroller } from '@/desktop/page-scroll';
import { routeScrollPane } from '@/desktop/window-viewport';
import { type RefObject, useLayoutEffect, useRef } from 'react';

export function useUpdateExpansion(expanded: boolean, trigger: RefObject<HTMLButtonElement | null>, reduced: boolean) {
  const expansion = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = expansion.current;
    const content = panel?.firstElementChild;
    const card = panel?.closest<HTMLElement>('.desktop-updates-host');
    if (!expanded || !panel || !content || !card) return;
    const pane = routeScrollPane(card) ?? pageScroller();
    if (!pane) return;

    // Scroll once, as soon as the growing pane has room for the final position.
    // Use layout heights so the spring's visual overshoot never moves the page.
    const initial = pane.scrollTop;
    let scrolling = false;
    const settled = () => {
      scrolling = false;
    };
    const observer = new ResizeObserver(() => {
      if (pane.scrollTop !== initial) return observer.disconnect();
      const bounds = card.getBoundingClientRect();
      const style = getComputedStyle(pane);
      const top = pane === document.scrollingElement ? 0 : pane.getBoundingClientRect().top + pane.clientTop;
      const start = top + (Number.parseFloat(style.scrollPaddingTop) || 0);
      const end = top + pane.clientHeight - (Number.parseFloat(style.scrollPaddingBottom) || 0);
      // The terminal frame shrinks during the spring. Its overflow still
      // reports the final log height, including the independently scrolling pre.
      const packages = content.querySelector<HTMLElement>(':scope > .package-content');
      const terminal = packages ? null : content.querySelector<HTMLElement>('.desktop-update-terminal');
      const height = terminal
        ? terminal.offsetTop +
          terminal.scrollHeight +
          terminal.offsetHeight -
          terminal.clientHeight +
          Number.parseFloat(getComputedStyle(terminal).marginBottom)
        : (packages?.offsetHeight ?? content.scrollHeight);
      const guidance = panel.closest('.package-content') && panel.previousElementSibling;
      const bottom = guidance ? guidance.getBoundingClientRect().bottom + height : bounds.bottom + height - panel.offsetHeight;
      const anchor = bounds.top >= start ? bounds.top : (trigger.current?.getBoundingClientRect().top ?? bounds.top);
      const distance = Math.min(anchor - start, bottom - end);
      if (distance < 1) return observer.disconnect();
      const target = initial + distance;
      if (pane.scrollHeight - pane.clientHeight < target && panel.offsetHeight < height - 1) return;
      observer.disconnect();
      scrolling = !reduced;
      pane.addEventListener('scrollend', settled, { once: true });
      pane.scrollTo({ top: target, behavior: reduced ? 'instant' : 'smooth' });
    });
    observer.observe(panel);
    return () => {
      observer.disconnect();
      pane.removeEventListener('scrollend', settled);
      if (scrolling) pane.scrollTo({ top: pane.scrollTop, behavior: 'instant' });
    };
  }, [expanded, reduced, trigger]);

  return expansion;
}
