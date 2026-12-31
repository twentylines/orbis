import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import './Grow.css';

const still = () => prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low';
const timing = { duration: 420, easing: 'cubic-bezier(0.22, 1.2, 0.36, 1)' };

/** Takes and gives up its room smoothly. With a `step` it also follows what is inside, and each new step bounces in. */
export function Grow({ open = true, step, className, children }: { open?: boolean; step?: string; className?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const height = useRef<number | null>(null);
  const shown = useRef<ReactNode>(null);
  const [present, setPresent] = useState(open);
  if (open) shown.current = children;
  if (open && !present) setPresent(true);
  const first = useRef(open);
  const start = useRef(step);
  const moved = useRef(false);
  if (step !== start.current) moved.current = true;
  const follows = step !== undefined;
  const follow = useRef<() => void>(undefined);

  useLayoutEffect(() => {
    const outer = box.current;
    const inner = outer?.firstElementChild;
    if (!present || !outer || !(inner instanceof HTMLElement) || typeof ResizeObserver !== 'function' || typeof outer.animate !== 'function') return;
    height.current = first.current ? inner.offsetHeight : 0;
    first.current = false;
    let animation: Animation | undefined;
    const fit = () => {
      const from = animation?.playState === 'running' ? outer.offsetHeight : (height.current ?? 0);
      const to = inner.offsetHeight;
      if (Math.abs(to - from) < 1 && height.current === to) return;
      height.current = to;
      animation?.cancel();
      if (still()) return;
      outer.dataset.growing = '';
      animation = outer.animate([{ height: `${from}px` }, { height: `${to}px` }], timing);
      animation.onfinish = () => delete outer.dataset.growing;
    };
    fit();
    if (!follows) return () => animation?.cancel();
    follow.current = fit;
    const observer = new ResizeObserver(fit);
    observer.observe(inner);
    return () => {
      follow.current = undefined;
      observer.disconnect();
      animation?.cancel();
    };
  }, [present, follows]);
  // At once, so that nothing below measures its place at the new height before the box starts from the old one.
  useLayoutEffect(() => follow.current?.());

  useEffect(() => {
    const outer = box.current;
    if (open || !present) return;
    if (!outer || still() || typeof outer.animate !== 'function') return setPresent(false);
    outer.dataset.growing = '';
    const animation = outer.animate(
      [
        { height: `${outer.offsetHeight}px`, opacity: 1 },
        { height: '0px', opacity: 0 },
      ],
      { duration: 240, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' },
    );
    animation.onfinish = () => setPresent(false);
    return () => animation.cancel();
  }, [open, present]);

  if (!present) return null;
  return (
    <div ref={box} className={className} data-grow="" inert={!open}>
      <div>
        <div key={step} data-grow-step={moved.current ? '' : undefined}>
          {shown.current}
        </div>
      </div>
    </div>
  );
}
