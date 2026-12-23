import { useCallback, useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { useAppContext } from '@/context/app-context';
import { ReceiverRequestWizard } from './receiver-request-wizard';
import { SourceRestoreRequests } from './source-restore-requests';
import './host-transfer-panel.css';

type Props = {
  mode?: 'receive' | 'both';
  embedded?: boolean;
  recoveryScene?: boolean;
  contained?: boolean;
  onActivityChange?: (active: boolean) => void;
  onDismiss?: () => void;
};
export function HostTransferPanel(props: Props = {}) {
  const id = useId();
  const { user } = useAppContext();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(false);
  const reportActivity = useCallback(
    (value: boolean) => {
      setActive(value);
      props.onActivityChange?.(value);
    },
    [props.onActivityChange],
  );
  if (user?.operator !== true) return null;
  if (props.embedded || props.mode === 'receive') return <ReceiverRequestWizard {...props} />;
  return (
    <section className="host-transfer-entry" data-contained={Boolean(props.contained)} aria-labelledby={`${id}-title`}>
      {props.contained ? <h3 id={`${id}-title`}>Restore from another server</h3> : <h2 id={`${id}-title`}>Restore from another server</h2>}
      <p>Bring an encrypted Orbis backup across your private network, then review it before restoring.</p>
      <div className="host-transfer-entry-actions">
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setOpen(true);
          }}
        >
          Connect
        </Button>
      </div>
      <SourceRestoreRequests />
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!active) setOpen(next);
        }}
      >
        <DialogContent
          size="md"
          className="host-transfer-window"
          closeDisabled={active}
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            if (active) event.preventDefault();
          }}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>Restore from another server</DialogTitle>
          </DialogHeader>
          <div className="modal-body host-transfer-window-body">
            <ReceiverRequestWizard embedded onActivityChange={reportActivity} onDismiss={() => setOpen(false)} />
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
