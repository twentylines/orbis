import { useContext, type ComponentProps } from 'react';
import { AnchoredDialogContent } from './AnchoredDialogContent';
import { DialogContent, DialogOpenContext } from './Dialog';
import { usePressed } from './pressed';

/** Grows out of what was pressed to open it. When nothing was, it opens in the middle. */
export function PressedDialogContent(props: Omit<ComponentProps<typeof DialogContent>, 'ref' | 'presentation'>) {
  const opener = usePressed(useContext(DialogOpenContext));
  return opener.current ? <AnchoredDialogContent topLayer={false} {...props} anchor={opener} /> : <DialogContent {...props} />;
}
