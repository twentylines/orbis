import { useRef, type MouseEventHandler, type RefObject } from 'react';
import { IconTrash } from '@tabler/icons-react';
import { Button } from '@/components/ui/Button';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { restoreBackupRemovalFocus } from './backup-removal-position';
import './backup-removal-confirmation.css';

export type BackupRemovalTarget = { kind: 'export' | 'import'; id: string };
export function BackupRemoveTrigger({ disabled, onClick }: { disabled: boolean; onClick: MouseEventHandler<HTMLButtonElement> }) {
  return (
    <Button type="button" variant="outline" disabled={disabled} onClick={onClick} data-backup-removal-trigger>
      <IconTrash size={18} className="backup-removal-trash" aria-hidden="true" />
      Remove
    </Button>
  );
}
export function backupRemovalContents({
  kind,
  busy,
  disabled,
  error,
  onCancel,
  onRemove,
}: {
  kind: BackupRemovalTarget['kind'];
  busy: boolean;
  disabled: boolean;
  error: string | null;
  onCancel: () => void;
  onRemove: () => void;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>{kind === 'export' ? 'Remove server backup copy?' : 'Remove uploaded backup?'}</DialogTitle>
      </DialogHeader>
      <DialogDescription>It is deleted from this server. Files saved on your device stay.</DialogDescription>
      {error ? <InlineFeedback>{error}</InlineFeedback> : null}
      <DialogFooter>
        <Button type="button" variant="outline" data-confirmation-cancel disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" intent="danger" disabled={busy || disabled} aria-busy={busy} onClick={onRemove}>
          <IconTrash size={18} aria-hidden="true" />
          Remove
        </Button>
      </DialogFooter>
    </>
  );
}
export function BackupRemovalConfirmation({
  target,
  anchor,
  fallback,
  deleted,
  busy,
  disabled,
  error,
  onCancel,
  onRemove,
}: {
  target: BackupRemovalTarget | null;
  anchor: RefObject<HTMLElement | null>;
  fallback: RefObject<HTMLElement | null>;
  deleted: RefObject<boolean>;
  busy: boolean;
  disabled: boolean;
  error: string | null;
  onCancel: () => void;
  onRemove: () => void;
}) {
  const last = useRef(target);
  if (target) last.current = target;
  return (
    <Dialog modal={false} open={target !== null} onOpenChange={(open) => !open && !busy && onCancel()}>
      <AnchoredDialogContent
        kind="question"
        anchor={anchor}
        data-destructive
        size="sm"
        closeDisabled={busy}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreBackupRemovalFocus([deleted.current ? null : anchor.current, fallback.current]);
        }}
      >
        {backupRemovalContents({ kind: last.current?.kind ?? 'export', busy, disabled, error, onCancel, onRemove })}
      </AnchoredDialogContent>
    </Dialog>
  );
}
