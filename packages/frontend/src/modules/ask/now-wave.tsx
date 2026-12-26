import { type CSSProperties, useState } from 'react';
import { NowMark } from './now-parts';
import './now-wave.css';

/** Every letter keeps the beat of the mark, also the ones that come later. */
function Letter({ char, index, since, isNew, from }: { char: string; index: number; since: number; isNew: boolean; from: number }) {
  const [style] = useState(
    () => ({ '--wave': `${index * 38 - (performance.now() - since)}ms`, '--enter': `${(index - from) * 20}ms` }) as CSSProperties,
  );
  return (
    <span data-letter="" data-new={isNew ? '' : undefined} style={style}>
      <span>{char}</span>
    </span>
  );
}

/** The mark beats, and the beat runs on through the letters. A new step changes only the letters that differ. */
export function NowWave({ words }: { words: string }) {
  const [turn, setTurn] = useState(() => ({ words, old: '', same: 0, count: 0, since: performance.now(), ids: [...words].map((_, i) => `0:${i}`) }));
  if (words !== turn.words) {
    let same = 0;
    while (same < words.length && words[same] === turn.words[same]) same++;
    const count = turn.count + 1;
    setTurn({ ...turn, words, old: turn.words, same, count, ids: [...words].map((_, i) => (i < same ? (turn.ids[i] ?? '') : `${count}:${i}`)) });
  }
  const { old, same, count, since, ids } = turn;
  return (
    <>
      <NowMark />
      <span className="ask-now-words">
        <span className="visually-hidden">{turn.words}</span>
        {old ? (
          <span key={count} data-old="" aria-hidden="true">
            <span>{old.slice(0, same)}</span>
            {[...old.slice(same)].map((char, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: The letters of a step never move.
              <span key={index} data-letter="" style={{ '--enter': `${index * 12}ms` } as CSSProperties}>
                {char}
              </span>
            ))}
          </span>
        ) : null}
        <span aria-hidden="true">
          {[...turn.words].map((char, index) => (
            <Letter key={ids[index]} char={char} index={index} since={since} isNew={!ids[index]?.startsWith('0:')} from={same} />
          ))}
        </span>
      </span>
    </>
  );
}
