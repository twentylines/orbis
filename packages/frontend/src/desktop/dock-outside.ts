// Any other use of the page, or Escape, closes a menu opened from the bar.
export function closeDockMenuOutside(nav: HTMLElement, close: () => void, escaped?: () => void) {
  const listening = new AbortController();
  const { signal } = listening;
  const outside = (event: Event) => {
    if (!(event.target instanceof Node) || !nav.contains(event.target)) close();
  };
  document.addEventListener('pointerdown', outside, { capture: true, signal });
  document.addEventListener('wheel', outside, { capture: true, passive: true, signal });
  nav.addEventListener(
    'focusout',
    (event) => {
      if (event.relatedTarget instanceof Node && !nav.contains(event.relatedTarget)) close();
    },
    { signal },
  );
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      escaped?.();
      close();
    },
    { capture: true, signal },
  );
  return listening;
}
