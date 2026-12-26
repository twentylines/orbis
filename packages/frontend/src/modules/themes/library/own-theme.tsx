import { type RefObject, useRef, useState } from 'react';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { Input } from '@/components/ui/Input';
import '@/modules/app/components/app-form-confirm.css';

export const themeGuide = 'https://github.com/twentylines/orbis-themes#readme';
/** Phones cannot choose folders. */
export const choosesFolders = typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype;

/** Focus goes back to its button without scrolling away from what the page has to say. */
export const focusQuietly = (button: RefObject<HTMLButtonElement | null>) => (event: Event) => {
  if (!button.current || button.current.disabled) return;
  event.preventDefault();
  button.current.focus({ preventScroll: true });
};

/** Asks for the name of a small theme that works. */
export function OwnTheme({
  open,
  setOpen,
  anchor,
  onCreate,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  anchor: RefObject<HTMLButtonElement | null>;
  onCreate: (name: string) => void;
}) {
  const [name, setName] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const change = (next: boolean) => {
    if (!next) setName('');
    setOpen(next);
  };
  const create = () => {
    if (!name.trim()) return field.current?.focus();
    change(false);
    onCreate(name.trim());
  };
  return (
    <Dialog open={open} onOpenChange={change}>
      <AnchoredDialogContent
        kind="dialog"
        action
        alignChoices
        size="md"
        anchor={anchor}
        className="app-form-confirm"
        onCloseAutoFocus={focusQuietly(anchor)}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          field.current?.focus({ preventScroll: true });
        }}
      >
        <DialogHeader>
          <DialogTitle>Create your own theme</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          {choosesFolders
            ? 'You get a small theme that works. Download it, change its files, then add the folder to see it.'
            : 'You get a small theme that works. Download it, change its files, then add it from a file.'}
        </DialogDescription>
        <ActionConfirmationChoices cancelLabel="Cancel" confirmLabel="Create" onCancel={() => change(false)} onConfirm={create} />
        <form
          part="dialog.body"
          className="orbis-dialog-section app-form-fields"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            create();
          }}
        >
          <Input ref={field} label="Name" value={name} maxLength={60} placeholder="Green hills" onChange={(event) => setName(event.target.value)} />
        </form>
      </AnchoredDialogContent>
    </Dialog>
  );
}
