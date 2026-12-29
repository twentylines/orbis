import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { SystemBackupsSettings } from './system-backups-settings';

/** Puts back a backup file that was downloaded from an Orbis server. */
export function RestoreFromFile() {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(false);
  return (
    <>
      <Button type="button" variant="outline" data-setting-review="restore-backup" onClick={() => setOpen(true)}>
        Choose file
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!active) setOpen(next);
        }}
      >
        <PressedDialogContent
          size="md"
          className="system-backups-window"
          closeDisabled={active}
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            if (active) event.preventDefault();
          }}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>Restore from a backup file</DialogTitle>
          </DialogHeader>
          <div className="modal-body system-backups-window-body">
            <SystemBackupsSettings embedded onActivityChange={setActive} onDismiss={() => setOpen(false)} />
          </div>
        </PressedDialogContent>
      </Dialog>
    </>
  );
}
