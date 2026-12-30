import { Button } from '@/components/ui/Button';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { usePressed } from '@/components/ui/Dialog/pressed';
import type { ComponentProps, ReactNode } from 'react';

type Props = Pick<ComponentProps<typeof DialogContent>, 'type' | 'size' | 'className' | 'busy' | 'restoreFocusTo'> & {
  title: ReactNode;
  submitLabel: string;
  cancelLabel?: string;
  intent: ComponentProps<typeof Button>['intent'];
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  children?: ReactNode;
};

/** Grows out of what was pressed. When nothing was, it asks in the middle. */
export function ConfirmDialog({ title, submitLabel, cancelLabel = 'Cancel', intent, isOpen, onClose, onConfirm, children, busy, ...content }: Props) {
  const opener = usePressed(isOpen);
  const destructive = intent === 'danger' || intent === 'warning';
  const words = (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      {children ? <DialogDescription>{children}</DialogDescription> : null}
    </>
  );
  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      {opener.current ? (
        <AnchoredDialogContent
          action
          anchor={opener}
          data-destructive={destructive || undefined}
          data-action-tint={destructive ? 'warning' : intent === 'success' ? 'success' : undefined}
          {...(!children && { 'aria-describedby': undefined })}
          {...content}
          busy={busy}
        >
          {words}
          <ActionConfirmationChoices
            confirmLabel={submitLabel}
            cancelLabel={cancelLabel}
            pending={busy === true}
            onCancel={onClose}
            onConfirm={onConfirm}
          />
        </AnchoredDialogContent>
      ) : (
        <DialogContent kind="question" data-destructive={destructive || undefined} {...content} busy={busy}>
          {words}
          <DialogFooter>
            <Button type="button" variant="outline" data-confirmation-cancel disabled={busy} onClick={onClose}>
              {cancelLabel}
            </Button>
            <Button onClick={onConfirm} intent={intent} disabled={busy}>
              {submitLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
