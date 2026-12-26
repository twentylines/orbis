import { useEffect, useRef, useState } from 'react';
import { NowArms } from './now-arms';
import { NowOrbit } from './now-orbit';
import { NowWave } from './now-wave';
import './ask-now.css';

const readable = 700;
/** Keeps a sentence long enough to be read when the next one follows at once. */
function useSteady(words: string) {
  const [shown, setShown] = useState(words);
  const since = useRef(0);
  useEffect(() => {
    if (words === shown) return;
    const timer = window.setTimeout(
      () => {
        since.current = performance.now();
        setShown(words);
      },
      Math.max(0, since.current + readable - performance.now()),
    );
    return () => window.clearTimeout(timer);
  }, [words, shown]);
  return shown;
}

const ideas = { arms: NowArms, orbit: NowOrbit, wave: NowWave };

/** What happens at this moment, as a line of the answer. */
export function Now({ step }: { step?: string }) {
  const words = useSteady(step ?? 'Thinking');
  const chosen = document.documentElement.dataset.thinking as keyof typeof ideas;
  const idea = chosen in ideas ? chosen : 'wave';
  const Idea = ideas[idea];
  return (
    <p part="chat.note" className="ask-now" data-idea={idea}>
      <Idea words={words} />
    </p>
  );
}
