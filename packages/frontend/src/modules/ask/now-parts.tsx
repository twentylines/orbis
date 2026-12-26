import { type CSSProperties, useState } from 'react';
import { spiralArm } from '@/components/orbis-logo/orbis-logo';

/** The Orbis mark with arms that can move one by one. */
export function NowMark() {
  return (
    <span className="ask-now-mark" aria-hidden="true">
      <svg viewBox="0 0 64 64" focusable="false" aria-hidden="true">
        {[0, 120, 240].map((angle, index) => (
          <g key={angle} transform={`rotate(${angle} 32 32)`}>
            <path pathLength={100} d={spiralArm} style={{ '--arm': index } as CSSProperties} />
          </g>
        ))}
        <circle cx="32" cy="32" r="3.8" />
      </svg>
    </span>
  );
}

/** The words of this moment, and the ones they replace on their way out. */
export function NowWords({ words }: { words: string }) {
  const [{ now, before, count }, setTurn] = useState({ now: words, before: '', count: 0 });
  if (words !== now) setTurn({ now: words, before: now, count: count + 1 });
  return (
    <span className="ask-now-words">
      {before ? (
        <span key={`old${count}`} data-old="" aria-hidden="true">
          {before}
        </span>
      ) : null}
      <span key={count} data-new={count ? '' : undefined}>
        {now}
      </span>
    </span>
  );
}
