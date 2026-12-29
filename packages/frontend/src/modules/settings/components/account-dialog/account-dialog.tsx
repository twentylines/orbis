import './account-dialog.css';
import { type ReactNode, useId } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';

/** Every change of an account is made in the same small popup, out of the button that asked for it. */
export function AccountDialog({
  open,
  onOpenChange,
  title,
  text,
  action,
  danger,
  pending = false,
  disabled,
  formId,
  onSubmit,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  text?: string;
  action: string;
  danger?: boolean;
  pending?: boolean;
  disabled?: boolean;
  /** Without `onSubmit`, the form inside. */
  formId?: string;
  onSubmit?: (form: FormData) => void;
  children?: ReactNode;
}) {
  const own = useId();
  const id = formId ?? own;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <PressedDialogContent
        size="sm"
        className="account-dialog"
        closeDisabled={pending}
        aria-busy={pending || undefined}
        aria-describedby={undefined}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="modal-body account-dialog-body">
          {text ? <p>{text}</p> : null}
          {onSubmit ? (
            <form
              id={id}
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                if (!pending && !disabled) onSubmit(new FormData(event.currentTarget));
              }}
            >
              {children}
            </form>
          ) : (
            children
          )}
        </div>
        <DialogFooter>
          <Button type="submit" form={id} intent={danger ? 'danger' : 'primary'} loading={pending} disabled={disabled}>
            {action}
          </Button>
        </DialogFooter>
      </PressedDialogContent>
    </Dialog>
  );
}
