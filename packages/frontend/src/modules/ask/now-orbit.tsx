import { type CSSProperties, useEffect, useRef } from 'react';
import { NowMark, NowWords } from './now-parts';
import './now-orbit.css';

const tail = [44, 35, 26, 17, 8];

const Path = ({ side }: { side: 'back' | 'front' }) => (
  <svg data-side={side} viewBox="-17 -16 34 32" focusable="false" aria-hidden="true">
    <ellipse rx="15.4" ry="6" pathLength={100} data-path="" />
    {tail.map((length, index) => (
      <ellipse key={length} rx="15.4" ry="6" pathLength={100} strokeWidth={1.1 + index * 0.65} style={{ '--tail': length } as CSSProperties} />
    ))}
  </svg>
);

/** A small body circles the mark, behind it and in front of it. A new step sends it round faster for a moment. */
export function NowOrbit({ words }: { words: string }) {
  const mark = useRef<HTMLSpanElement>(null);
  const last = useRef(words);
  useEffect(() => {
    if (last.current === words) return;
    last.current = words;
    const laps = mark.current?.getAnimations?.({ subtree: true }) ?? [];
    const start = performance.now();
    let frame = requestAnimationFrame(function ease(now) {
      const left = Math.max(0, 1 - (now - start) / 900);
      for (const lap of laps) lap.playbackRate = 1 + 2.2 * left;
      if (left) frame = requestAnimationFrame(ease);
    });
    return () => {
      cancelAnimationFrame(frame);
      for (const lap of laps) lap.playbackRate = 1;
    };
  }, [words]);
  return (
    <>
      <span ref={mark} className="now-orbit">
        <Path side="back" />
        <NowMark />
        <Path side="front" />
      </span>
      <NowWords words={words} />
    </>
  );
}
