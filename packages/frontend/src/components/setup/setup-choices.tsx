import { type KeyboardEvent, type ReactNode, useState } from 'react';

export type Choice = { key: string; label: string; pressed: boolean; content?: ReactNode; colour?: string };

/** Pictures and words to choose from. The arrow keys move through them, and up and down also into the next group. */
export function Choices({
  label,
  className,
  columns,
  choices,
  several,
  onChoose,
}: {
  label: string;
  className: string;
  columns: number;
  choices: Choice[];
  /** More than one may be chosen, so moving does not choose. */
  several?: boolean;
  onChoose: (key: string) => void;
}) {
  const [focused, setFocused] = useState(-1);
  const chosen = choices.findIndex(({ pressed }) => pressed);
  const stop = focused >= 0 && focused < choices.length ? focused : Math.max(0, chosen);
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
    if (!step) return;
    event.preventDefault();
    const group = event.currentTarget.closest<HTMLElement>('[data-choices]');
    if (!group) return;
    const next = group.querySelectorAll('button')[index + step];
    if (next) {
      next.focus();
      const choice = choices[index + step];
      if (!several && choice) onChoose(choice.key);
    } else if (Math.abs(step) > 1 || columns === 1) {
      const groups = [...(event.currentTarget.closest('.setup-body')?.querySelectorAll<HTMLElement>('[data-choices]') ?? [])];
      const other = groups[groups.indexOf(group) + Math.sign(step)];
      other?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus();
    }
  };
  return (
    <fieldset className={className} aria-label={label} data-choices="" onBlur={() => setFocused(-1)}>
      {choices.map((choice, index) => (
        <button
          key={choice.key}
          type="button"
          aria-pressed={choice.pressed}
          aria-label={choice.label}
          tabIndex={index === stop ? 0 : -1}
          style={choice.colour ? { background: choice.colour } : undefined}
          onFocus={() => setFocused(index)}
          onKeyDown={(event) => move(event, index)}
          onClick={() => onChoose(choice.key)}
        >
          {choice.content}
        </button>
      ))}
    </fieldset>
  );
}
