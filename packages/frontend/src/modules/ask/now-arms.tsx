import { NowMark, NowWords } from './now-parts';
import './now-arms.css';

/** The arms of the mark wake one after another: each draws in, springs out and settles. */
export const NowArms = ({ words }: { words: string }) => (
  <>
    <NowMark />
    <NowWords words={words} />
  </>
);
