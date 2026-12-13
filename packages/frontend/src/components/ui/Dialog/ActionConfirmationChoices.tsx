import { IconCheck, IconLoader2, IconX } from '@tabler/icons-react';
import { Button } from '../Button';
import { DialogFooter } from './Dialog';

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
  return (
    <DialogFooter className="orbis-action-choices">
      <Button
        type="button"
        size="icon"
        variant="outline"
        data-confirmation-cancel
        aria-label={cancelLabel}
        title={cancelLabel}
        disabled={cancelDisabled}
        onClick={onCancel}
      >
        <IconX size={20} aria-hidden="true" />
      </Button>
      <Button
        type="button"
        size="icon"
        intent="primary"
        aria-label={confirmLabel}
        title={confirmLabel}
        aria-busy={pending}
        disabled={pending || disabled}
        onClick={onConfirm}
      >
        {pending ? <IconLoader2 className="orbis-action-pending" size={20} aria-hidden="true" /> : <IconCheck size={20} aria-hidden="true" />}
      </Button>
    </DialogFooter>
  );
}
