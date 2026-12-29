import { useContext } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../Button';
import { DialogFooter } from './Dialog';
import { DialogEndContext, QuestionFormContext } from './question-form';

export type NamedChoice = { label: string; onChoose: () => void; disabled?: boolean; pending?: boolean };

/** Two answers that both do something, so each one needs its name. The last one is the usual one. */
export function NamedChoices({ choices, cancelLabel, onCancel }: { choices: NamedChoice[]; cancelLabel: string; onCancel: () => void }) {
  const end = useContext(DialogEndContext);
  const form = useContext(QuestionFormContext);
  const buttons = choices.map(({ label, onChoose, disabled, pending }, index) => (
    <Button
      key={label}
      type="button"
      {...(index === choices.length - 1 ? { intent: 'primary' as const } : { variant: 'outline' as const })}
      loading={pending}
      disabled={disabled || pending}
      onClick={onChoose}
    >
      {label}
    </Button>
  ));
  if (!form) return <DialogFooter className="orbis-named-choices">{buttons}</DialogFooter>;
  const answers = (
    <DialogFooter>
      <Button type="button" variant="outline" data-confirmation-cancel onClick={onCancel}>
        {cancelLabel}
      </Button>
      {buttons}
    </DialogFooter>
  );
  return end === undefined ? answers : end && createPortal(answers, end);
}
