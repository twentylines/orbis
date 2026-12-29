import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import { useReducedMotion } from './motion-preferences';
import { centreOf, type ServerArrangement } from './server-arrangement';
import './server-cards.css';

type Props = {
  label: string;
  /** The place of the chosen card. */
  index: number;
  count: number;
  arrange: (width: number) => Omit<ServerArrangement, 'look'> & { look: string };
  children: ReactNode;
};

/** The row the server cards stand in. When it is too long for its place it moves sideways and keeps the chosen card in the middle. */
export function ServerStrip({ label, index, count, arrange, children }: Props) {
  const reduced = useReducedMotion();
  const row = useRef<HTMLDivElement>(null);
  const current = useRef(arrange);
  current.current = arrange;
  const [width, setWidth] = useState(0);
  // The first size is where the cards stand, not a movement to there.
  const [still, setStill] = useState(true);
  const [more, setMore] = useState({ before: false, after: false });
  const { look, narrow, scroll, open, closed } = arrange(width);

  // biome-ignore lint/correctness/useExhaustiveDependencies: More cards make the row longer without a new size.
  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    const look = () => {
      const { scrollLeft, scrollWidth, clientWidth } = element;
      const next = { before: scrollLeft > 2, after: scrollLeft < scrollWidth - clientWidth - 2 };
      setMore((now) => (now.before === next.before && now.after === next.after ? now : next));
    };
    const measure = () => {
      const next = element.clientWidth;
      if (next) setWidth((now) => (now && JSON.stringify(current.current(now)) === JSON.stringify(current.current(next)) ? now : next));
      look();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    element.addEventListener('scroll', look, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', look);
    };
  }, [count]);

  useEffect(() => {
    if (!width) return;
    const frame = requestAnimationFrame(() => setStill(false));
    return () => cancelAnimationFrame(frame);
  }, [width]);

  const placed = useRef(false);
  useLayoutEffect(() => {
    const element = row.current;
    if (!element || !scroll || index < 0) {
      placed.current = false;
      return;
    }
    element.scrollTo?.({ left: centreOf(index, element.clientWidth, { open, closed }), behavior: placed.current && !reduced ? 'smooth' : 'instant' });
    placed.current = true;
  }, [index, scroll, open, closed, reduced]);

  const choose = (event: KeyboardEvent<HTMLElement>) => {
    const cards = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')];
    const at = cards.indexOf(event.target as HTMLButtonElement);
    const steps: Record<string, number> = {
      ArrowRight: at + 1,
      ArrowDown: at + 1,
      ArrowLeft: at - 1,
      ArrowUp: at - 1,
      Home: 0,
      End: cards.length - 1,
    };
    const next = steps[event.key];
    if (at < 0 || next === undefined) return;
    event.preventDefault();
    const card = cards[(next + cards.length) % cards.length];
    card?.focus({ preventScroll: true });
    card?.click();
  };
  const move = (way: 1 | -1) => {
    const element = row.current;
    element?.scrollBy({ left: way * element.clientWidth * 0.7, behavior: reduced ? 'instant' : 'smooth' });
  };
  return (
    <div className="server-strip" data-before={(scroll && more.before) || undefined} data-after={(scroll && more.after) || undefined}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: It is a radiogroup, unless there is one server. */}
      <div
        ref={row}
        part="choices"
        className="server-cards"
        {...{ role: count > 1 ? 'radiogroup' : 'group', 'aria-label': label }}
        data-look={look}
        data-narrow={(width > 0 && narrow) || undefined}
        data-scroll={scroll || undefined}
        data-still={still || undefined}
        onKeyDown={choose}
        style={{ '--card-open': `${open}px`, '--card-closed': `${closed}px` } as CSSProperties}
      >
        {children}
      </div>
      {scroll ? (
        <>
          <button type="button" className="server-strip-more" data-way="back" tabIndex={-1} aria-hidden="true" onClick={() => move(-1)}>
            <IconChevronLeft size={20} />
          </button>
          <button type="button" className="server-strip-more" data-way="on" tabIndex={-1} aria-hidden="true" onClick={() => move(1)}>
            <IconChevronRight size={20} />
          </button>
        </>
      ) : null}
    </div>
  );
}

/** One card of the row: all of it chooses the server, and a suspended one has its power button on top. */
export function ServerCard({
  label,
  chosen,
  onChoose,
  wake,
  children,
  ...marks
}: {
  label: string;
  chosen: boolean;
  onChoose: () => void;
  wake: ReactNode;
  children: ReactNode;
} & { [mark: `data-${string}`]: string | boolean | undefined }) {
  return (
    <div part="card" className="server-card update-server" data-chosen={chosen || undefined} {...marks}>
      {/* biome-ignore lint/a11y/useSemanticElements: A card holds more than a native radio can. */}
      <button
        type="button"
        role="radio"
        className="server-card-hit"
        aria-checked={chosen}
        aria-label={label}
        tabIndex={chosen ? 0 : -1}
        onClick={onChoose}
      />
      {children}
      {wake}
    </div>
  );
}
