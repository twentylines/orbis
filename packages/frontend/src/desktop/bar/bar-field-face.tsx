import { IconSearch } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { AskMark } from '@/modules/ask/ask-mark';
import type { AskNews } from '../ask-bar';
import { RollText } from './roll-text';

const readyTime = 2000;
export const isApple = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform);
const lasted = (seconds: number) => (seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`);

export type FieldFace = { text: string; quiet: boolean; mark: boolean; lit: boolean; side?: string; since?: number };

/** What the field says while it is closed. An answer is announced for a moment, then the field is ready for the next words. */
export function useFieldFace(news: AskNews | undefined, open: boolean, rest: string): FieldFace {
  const [{ last, announced, opened }, turn] = useState<{ last?: AskNews; announced: boolean; opened: boolean }>({ announced: false, opened: false });
  const ready = news !== undefined && !news.working && !news.answer;
  if (news !== last || (open && !opened))
    turn({ last: news, opened: opened || open, announced: ready && (announced || last?.working === true || !(opened || open)) });
  useEffect(() => {
    if (!announced) return;
    const timer = window.setTimeout(() => turn((state) => ({ ...state, announced: false })), readyTime);
    return () => window.clearTimeout(timer);
  }, [announced]);
  if (!news || (ready && !announced)) return { text: rest, quiet: true, mark: false, lit: false };
  return { text: news.text, quiet: false, mark: true, lit: news.working, side: news.side, since: news.working ? news.since : undefined };
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return lasted(Math.max(0, Math.floor((now - since) / 1000)));
}

/** Drawn twice at the same place: in the bar, and in the card while it grows out of the field. */
export function BarFieldFace({ text, quiet, mark, lit, side, since }: FieldFace) {
  const [marked, setMarked] = useState(mark);
  if (mark && !marked) setMarked(true);
  return (
    <span className="bar-face" data-mark={mark || undefined} aria-hidden="true">
      <span className="bar-face-icon">
        <IconSearch size={20} />
        {marked ? <AskMark size={24} lit={lit} /> : null}
      </span>
      <RollText text={text} quiet={quiet} />
      {since !== undefined || side ? (
        <span className="bar-face-side">{since === undefined ? side : <Elapsed since={since} />}</span>
      ) : mark ? null : (
        <kbd className="bar-cap">{isApple ? '⌘K' : 'Ctrl K'}</kbd>
      )}
    </span>
  );
}
