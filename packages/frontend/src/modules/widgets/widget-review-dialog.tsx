import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { stepTitles, useWidgetSteps, WidgetSteps } from './widget-steps';
import './widget-library.css';

type Props = { digest?: string | undefined; id: string; open: boolean; onClose: (used: boolean) => void; onUse?: () => Promise<void> };

function Review({ id, digest, onClose, onUse }: Omit<Props, 'open'>) {
  const steps = useWidgetSteps({ name: 'review', id });
  const editing = steps.step?.name === 'edit';
  return (
    <PressedDialogContent className="widget-dialog" size={editing ? 'xl' : 'lg'} onInteractOutside={(event) => editing && event.preventDefault()}>
      <DialogHeader>
        <DialogTitle>{stepTitles[steps.step?.name ?? 'review']}</DialogTitle>
      </DialogHeader>
      <WidgetSteps digest={digest} steps={steps} onLeave={onClose} onUse={onUse} />
    </PressedDialogContent>
  );
}

/** The review of one draft by itself, for places that know its id. */
export function WidgetReviewDialog({ id, digest, open, onClose, onUse }: Props) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose(false)}>
      {open ? <Review digest={digest} key={id} id={id} onClose={onClose} onUse={onUse} /> : null}
    </Dialog>
  );
}
