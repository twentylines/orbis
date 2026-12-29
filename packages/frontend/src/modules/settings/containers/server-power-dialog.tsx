import { useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { orderPower } from '@/desktop/server-power';

export const powerWords = {
  suspend: { verb: 'Suspend', effect: 'Orbis sleeps there until you wake it. Its apps keep running.' },
  restart: { verb: 'Restart', effect: 'Its apps stop until the server is back.' },
  poweroff: { verb: 'Shut down', effect: 'Its apps stop. Only the power button of the computer turns it on again.' },
};
export const powerChoices = ['suspend', 'restart', 'poweroff'] as const;
export type PowerQuestion = { id: string; name: string; action: (typeof powerChoices)[number] };

/** Asks before another server is suspended, restarted or shut down. */
export function ServerPowerDialog({ order, onClose }: { order: PowerQuestion | null; onClose: () => void }) {
  const last = useRef(order);
  if (order) last.current = order;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const asked = order ?? last.current;
  if (!asked) return null;
  const { verb, effect } = powerWords[asked.action];
  const close = () => {
    setProblem('');
    onClose();
  };
  const confirm = async () => {
    setBusy(true);
    setProblem('');
    try {
      await orderPower(asked.id, asked.action);
      close();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The server did not answer.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={order !== null} onOpenChange={(open) => !open && !busy && close()}>
      <PressedDialogContent kind="question" busy={busy} size="sm">
        <DialogHeader>
          <DialogTitle>
            {verb} {asked.name}?
          </DialogTitle>
        </DialogHeader>
        <DialogDescription>{effect}</DialogDescription>
        {problem ? (
          <p className="server-power-problem" role="alert">
            {problem}
          </p>
        ) : null}
        <DialogFooter>
          <Button data-cancel variant="outline" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button intent={asked.action === 'poweroff' ? 'danger' : 'primary'} loading={busy} onClick={() => void confirm()}>
            {verb}
          </Button>
        </DialogFooter>
      </PressedDialogContent>
    </Dialog>
  );
}
