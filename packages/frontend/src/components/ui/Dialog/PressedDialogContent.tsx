import { useContext, type ComponentProps, type RefObject } from 'react';
import { AnchoredDialogContent } from './AnchoredDialogContent';
import { DialogContent, DialogOpenContext } from './Dialog';
import { usePressed } from './pressed';

/** Grows out of what was pressed to open it. When nothing was, it opens in the middle. */
export function PressedDialogContent({
  from,
  inPlace,
  ...props
}: Omit<ComponentProps<typeof DialogContent>, 'ref' | 'presentation'> & {
  /** What was pressed, when this takes the place of another dialog. */
  from?: RefObject<HTMLElement | null>;
  inPlace?: boolean;
}) {
  const pressed = usePressed(useContext(DialogOpenContext));
  const opener = from ?? pressed;
  return opener.current ? <AnchoredDialogContent topLayer={false} inPlace={inPlace} {...props} anchor={opener} /> : <DialogContent {...props} />;
}
