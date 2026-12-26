import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';

/** A text that shows its start and grows to the whole at a press. Marking a part of it does not count as a press. */
export function useUnfold() {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const onClick = () => {
    const text = ref.current;
    const marked = window.getSelection();
    if (!text || (marked && !marked.isCollapsed && text.contains(marked.anchorNode))) return;
    const before = text.offsetHeight;
    flushSync(() => setOpen(!open));
    const reveal = () => open || text.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    if (document.documentElement.dataset.orbisMotion === 'reduced' || !text.animate) return reveal();
    const frame = (height: number) => ({ height: `${height}px`, overflow: 'hidden' });
    text.animate([frame(before), frame(text.offsetHeight)], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }).onfinish = reveal;
  };
  return { open, press: { ref, onClick, type: 'button' as const, 'aria-expanded': open } };
}
