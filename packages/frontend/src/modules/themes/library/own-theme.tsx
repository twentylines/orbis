import { type RefObject, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { Input } from '@/components/ui/Input';
import '@/modules/app/components/app-form-confirm.css';

const guide = 'https://github.com/twentylines/orbis-themes/blob/main/docs/README.md';
/** Phones cannot choose folders. */
const choosesFolders = typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype;

export const ThemeGuideLink = ({ children }: { children: string }) => (
  <Button asChild>
    <a href={guide} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  </Button>
);

/** Focus goes back to its button without scrolling away from what the page has to say. */
export const focusQuietly = (button: RefObject<HTMLButtonElement | null>) => (event: Event) => {
  if (!button.current || button.current.disabled) return;
  event.preventDefault();
  button.current.focus({ preventScroll: true });
};

/** Makes a small theme that works, and takes the folder of a theme as it is on this computer. */
export function OwnTheme({
  busy,
  onCreate,
  onFolder,
}: {
  busy: boolean;
  onCreate: (name: string) => void;
  onFolder: (files: File[], from: HTMLButtonElement | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const choose = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const create = () => {
    if (!name.trim()) return field.current?.focus();
    setOpen(false);
    onCreate(name.trim());
  };
  return (
    <div className="theme-pack-actions">
      <Button
        ref={button}
        type="button"
        disabled={busy}
        onClick={() => {
          setName('');
          setOpen(true);
        }}
      >
        Create your own
      </Button>
      {choosesFolders ? (
        <Button ref={choose} type="button" disabled={busy} onClick={() => folder.current?.click()}>
          Add a folder
        </Button>
      ) : null}
      <ThemeGuideLink>How themes work</ThemeGuideLink>
      <input
        ref={folder}
        type="file"
        aria-label="Theme folder"
        hidden
        {...{ webkitdirectory: '' }}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          if (files.length) onFolder(files, choose.current);
        }}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <AnchoredDialogContent
          kind="dialog"
          action
          alignChoices
          size="md"
          anchor={button}
          className="app-form-confirm"
          onCloseAutoFocus={focusQuietly(button)}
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
          <ActionConfirmationChoices cancelLabel="Cancel" confirmLabel="Create" onCancel={() => setOpen(false)} onConfirm={create} />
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
    </div>
  );
}
