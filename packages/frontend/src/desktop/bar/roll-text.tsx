import { useState } from 'react';

/** One line of text. A new one rolls in from below while the old one leaves at the top. */
export function RollText({ text, quiet = false }: { text: string; quiet?: boolean }) {
  const [{ now, before, turn }, turnTo] = useState<{ now: Line; before?: Line; turn: number }>({ now: { text, quiet }, turn: 0 });
  if (text !== now.text) turnTo({ now: { text, quiet }, before: now, turn: turn + 1 });
  return (
    <span className="bar-roll">
      {before ? (
        <span
          key={`${turn} before`}
          className="bar-roll-out"
          data-quiet={before.quiet || undefined}
          aria-hidden="true"
          onAnimationEnd={() => turnTo((state) => ({ now: state.now, turn: state.turn }))}
        >
          {before.text}
        </span>
      ) : null}
      <span key={turn} className={turn ? 'bar-roll-in' : undefined} data-quiet={quiet || undefined}>
        {now.text}
      </span>
    </span>
  );
}
type Line = { text: string; quiet: boolean };
