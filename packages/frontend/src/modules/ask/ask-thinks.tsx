import { type CSSProperties, type RefObject, useEffect, useId, useRef } from 'react';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import './ask-thinks.css';
import './thinks-dots.css';
import './thinks-shape.css';
import './thinks-tiles.css';
import './thinks-drop.css';

const three = [0, 1, 2].map((index) => <i key={index} style={{ '--turn': index } as CSSProperties} />);

function Drop() {
  const id = useId();
  return (
    <svg viewBox="0 0 24 24" focusable="false" aria-hidden="true">
      <filter id={id} x="-50%" y="-50%" width="200%" height="200%" colorInterpolationFilters="sRGB">
        <feGaussianBlur stdDeviation="1.5" />
        <feColorMatrix values="1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 20 -9" />
      </filter>
      <g filter={`url(#${id})`}>
        <circle cx="12" cy="12" r="6.4" />
        <circle cx="12" cy="12" r="3.9" />
      </g>
    </svg>
  );
}

const icons = { dots: () => three, shape: () => <i />, tiles: () => three, drop: Drop };

/** What happens at this moment: a small sign of its own that moves, and the words beside it. */
export function AskThinks({ line, words }: { line: RefObject<HTMLParagraphElement | null>; words: string }) {
  const sign = useRef<HTMLSpanElement>(null);
  const last = useRef(words);
  const chosen = document.documentElement.dataset.thinking as keyof typeof icons;
  const icon = chosen in icons ? chosen : 'tiles';
  const Icon = icons[icon];
  useEffect(() => {
    if (last.current === words) return;
    last.current = words;
    if (!sign.current?.animate || prefersReducedMotion()) return;
    const landing = getComputedStyle(sign.current).getPropertyValue('--ask-bounce').trim() || 'ease-out';
    sign.current.animate(
      [
        { translate: '0 0', scale: '1 1', easing: 'ease-out' },
        { translate: '0 1px', scale: '1.12 0.82', offset: 0.12, easing: 'cubic-bezier(0.2, 0.7, 0.4, 1)' },
        { translate: '0 -6px', scale: '0.95 1.08', offset: 0.34, easing: 'cubic-bezier(0.6, 0, 0.9, 0.5)' },
        { translate: '0 0', scale: '1.14 0.84', offset: 0.52, easing: landing },
        { translate: '0 0', scale: '1 1' },
      ],
      { duration: 640 },
    );
  }, [words]);
  return (
    <p ref={line} part="chat.note" className="ask-thinks" data-icon={icon}>
      <span ref={sign} className="ask-thinks-icon" aria-hidden="true">
        <Icon />
      </span>
      <span key={words}>{words}</span>
    </p>
  );
}
