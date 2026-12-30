import { useContext } from 'react';
import { createPortal } from 'react-dom';
import { IconCheck, IconLoader2, IconX } from '@tabler/icons-react';
import { Button } from '../Button';
import { DialogFooter } from './Dialog';
import { DialogEndContext, QuestionFormContext } from './question-form';

export function ActionConfirmationChoices({
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
  pending,
  disabled,
  cancelDisabled,
}: {
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  pending?: boolean;
  disabled?: boolean;
  cancelDisabled?: boolean;
}) {
  const end = useContext(DialogEndContext);
  if (useContext(QuestionFormContext)) {
    const answers = (
      <DialogFooter>
        <Button type="button" variant="outline" data-confirmation-cancel disabled={cancelDisabled} onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button type="button" intent="primary" loading={pending} disabled={pending || disabled} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </DialogFooter>
    );
    return end === undefined ? answers : end && createPortal(answers, end);
  }
  return (
    <DialogFooter className="orbis-action-choices">
      <Button
        type="button"
        size="icon"
        variant="outline"
        data-confirmation-cancel
        aria-label={cancelLabel}
        disabled={cancelDisabled}
        onClick={onCancel}
      >
        <IconX size={20} aria-hidden="true" />
        <span className="orbis-action-label">{cancelLabel}</span>
      </Button>
      <Button
        type="button"
        size="icon"
        intent="primary"
        aria-label={confirmLabel}
        aria-busy={pending}
        disabled={pending || disabled}
        onClick={onConfirm}
      >
        {pending ? <IconLoader2 className="orbis-action-pending" size={20} aria-hidden="true" /> : <IconCheck size={20} aria-hidden="true" />}
        <span className="orbis-action-label">{confirmLabel}</span>
      </Button>
    </DialogFooter>
  );
}
