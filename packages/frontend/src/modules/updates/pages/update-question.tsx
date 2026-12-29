import type { ReactNode, RefObject } from 'react';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { NamedChoices } from '@/components/ui/Dialog/NamedChoices';

/** The other servers the same update waits on, and how to start it there. */
export type Elsewhere = { names: string[]; run: () => void };

export const listed = (names: string[]) => new Intl.ListFormat('en-GB').format(names);
export const onEvery = (names: string[]) => (names.length === 1 ? 'Both servers' : `All ${names.length + 1} servers`);
export const waitsToo = (names: string[], what = 'this update') =>
  names.length > 3 ? `${names.length} other servers have ${what} too.` : `${listed(names)} ${names.length === 1 ? 'has' : 'have'} ${what} too.`;

type Props = {
  open: boolean;
  anchor: RefObject<HTMLElement | null>;
  title: string;
  text?: ReactNode;
  /** The server the button belongs to. */
  name: string;
  /** Here `run` starts it everywhere, also on the server of the button. */
  elsewhere?: Elsewhere;
  confirmLabel: string;
  onClose: () => void;
  onClosed?: () => void;
  onConfirm: () => void;
};

/** Asks before an update. When other servers wait for the same one, it asks where. */
export function UpdateQuestion({ open, anchor, title, text, name, elsewhere, confirmLabel, onClose, onClosed, onConfirm }: Props) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <AnchoredDialogContent action size="sm" anchor={anchor} onCloseAutoFocus={onClosed} {...(!text && { 'aria-describedby': undefined })}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {text ? <DialogDescription>{text}</DialogDescription> : null}
        {elsewhere?.names.length ? (
          <NamedChoices
            cancelLabel="Cancel"
            onCancel={onClose}
            choices={[
              { label: `Only ${name}`, onChoose: onConfirm },
              { label: onEvery(elsewhere.names), onChoose: elsewhere.run },
            ]}
          />
        ) : (
          <ActionConfirmationChoices cancelLabel="Cancel" confirmLabel={confirmLabel} onCancel={onClose} onConfirm={onConfirm} />
        )}
      </AnchoredDialogContent>
    </Dialog>
  );
}
