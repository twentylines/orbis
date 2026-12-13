import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogTrigger } from '@/components/ui/Dialog';
import { copyText } from '@/lib/clipboard';
import './sentinel-console.css';

const legacyCommand = 'sudo /usr/bin/python3 -I -B /opt/orbis/host-service/orbis-host-service.py --sentinel';

export function SentinelConsole({ cli }: { cli: boolean }) {
  const command = cli ? 'orbis recovery' : legacyCommand;
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setFeedback('');
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">Console instructions</Button>
      </DialogTrigger>
      <DialogContent size="sm" hideClose>
        <DialogHeader>
          <DialogTitle>Recover an interrupted update</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          Run this command on the server or over SSH. Review the interrupted update before confirming recovery.
          <code className="sentinel-console-command">{command}</code>
          {feedback ? <output>{feedback}</output> : null}
        </DialogDescription>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Close
          </Button>
          <Button onClick={async () => setFeedback((await copyText(command)) ? 'Command copied.' : 'Select the command to copy it manually.')}>
            Copy command
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
