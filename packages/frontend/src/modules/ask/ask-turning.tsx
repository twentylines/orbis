import { useRef } from 'react';

/** Words that turn over like a flap when they change: the old ones leave upwards, the new ones come from below. */
export function Turning({ children, className = '' }: { children: string; className?: string }) {
  const turns = useRef({ now: children, before: '', count: 0 });
  const { current } = turns;
  if (current.now !== children) turns.current = { now: children, before: current.now, count: current.count + 1 };
  const { now, before, count } = turns.current;
  return (
    <span className={`ask-turning ${className}`.trim()}>
      <span key={count} data-turned={count > 0 || undefined}>
        {now}
      </span>
      {before ? (
        <span key={`${count} before`} data-turned="" aria-hidden="true">
          {before}
        </span>
      ) : null}
    </span>
  );
}
