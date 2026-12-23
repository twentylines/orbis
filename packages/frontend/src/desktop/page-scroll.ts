import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router';

// Touch screens scroll the workspace and leave the document still, so browser
// controls never resize the page underneath fixed chrome.
export function pageScroller(): Element {
  const shell = document.querySelector('.desktop[data-page-scroll]');
  if (shell && /^(auto|scroll)$/.test(getComputedStyle(shell).overflowY)) return shell;
  return document.scrollingElement ?? document.documentElement;
}

export function usePageScrollRestoration(ready: boolean) {
  const { key, hash } = useLocation();
  const action = useNavigationType();
  const positions = useRef(new Map<string, number>());
  // biome-ignore lint/correctness/useExhaustiveDependencies: A position belongs to one history entry; the action and hash only describe it.
  useLayoutEffect(() => {
    const scroller = pageScroller();
    // The router restores the document's own position.
    if (!ready || scroller === document.scrollingElement) return;
    const saved = action === 'POP' ? positions.current.get(key) : undefined;
    if (saved !== undefined || !hash) scroller.scrollTop = saved ?? 0;
    const remember = () => {
      positions.current.set(key, scroller.scrollTop);
    };
    scroller.addEventListener('scroll', remember, { passive: true });
    return () => scroller.removeEventListener('scroll', remember);
  }, [key, ready]);
}

// WebKit hands a swipe to the browser when nothing under the finger can take
// it, even from a pane that contains its overscroll but has nothing to scroll.
export function swipeStaysInside(target: Element, dx: number, dy: number) {
  const vertical = Math.abs(dy) >= Math.abs(dx);
  const travel = vertical ? -dy : -dx;
  for (let node: Element | null = target; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    const style = getComputedStyle(node);
    const extent = vertical ? node.scrollHeight - node.clientHeight : node.scrollWidth - node.clientWidth;
    if (extent > 0 && /^(auto|scroll)$/.test(vertical ? style.overflowY : style.overflowX)) {
      const position = vertical ? node.scrollTop : node.scrollLeft;
      if (travel < 0 ? position > 0 : position < extent - 1) return true;
      if (/^(contain|none)$/.test(vertical ? style.overscrollBehaviorY : style.overscrollBehaviorX)) return true;
    }
    // Fixed chrome does not scroll with the pane it is written inside.
    if (style.position === 'fixed') return false;
  }
  return false;
}

const nativeDrag = 'input[type="range"], input:focus, textarea:focus, [contenteditable="true"]:focus';

export function holdPageStill() {
  let start: { x: number; y: number; target: Element } | null = null;
  let held: boolean | null = null;
  const begin = (event: TouchEvent) => {
    const touch = event.touches[0];
    held = null;
    start =
      event.touches.length === 1 && touch && event.target instanceof Element && !event.target.closest(nativeDrag)
        ? { x: touch.clientX, y: touch.clientY, target: event.target }
        : null;
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!start || !touch || event.touches.length > 1 || (window.visualViewport?.scale ?? 1) > 1.01) return;
    if (held === null) {
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (!dx && !dy) return;
      held = !swipeStaysInside(start.target, dx, dy);
    }
    if (held && event.cancelable) event.preventDefault();
  };
  document.addEventListener('touchstart', begin, { capture: true, passive: true });
  document.addEventListener('touchmove', move, { capture: true, passive: false });
  return () => {
    document.removeEventListener('touchstart', begin, true);
    document.removeEventListener('touchmove', move, true);
  };
}
