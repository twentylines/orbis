import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { useCluster } from '@/desktop/cluster';
import { useHostUpdateWatch } from '@/desktop/host-update-watch';
import { orbisRelease } from '@/desktop/orbis-version';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useCoreDownload } from '@/modules/updates/pages/use-core-download';

export default function SetupUpdatePrompt({ onDone }: { onDone: () => void }) {
  const { offer, packageJob, restart, restartError, departing } = useHostUpdateWatch();
  const cluster = useCluster();
  const navigate = useNavigate();
  const location = useLocation();
  const visible = useWindowVisible();
  const download = useCoreDownload();
  const [dismissed, setDismissed] = useState(false);
  const shown = useRef<string | null>(null);
  const release = offer?.release;
  const available = Boolean(
    release &&
      offer?.packageJob.isSuccess &&
      packageJob?.state !== 'running' &&
      packageJob?.state !== 'queued' &&
      restart &&
      !restartError &&
      restart.job?.state !== 'restarting' &&
      !departing,
  );
  const home = location.pathname === '/dashboard' && !cluster.merged && cluster.selectedServer?.local !== false;
  const tag = home && visible && available ? release?.tag : undefined;
  useEffect(() => {
    if (dismissed) return;
    if (!home || !visible || (shown.current && shown.current !== tag)) {
      onDone();
      return;
    }
    if (tag) {
      shown.current = tag;
      return;
    }
    const limit = window.setTimeout(onDone, 20_000);
    window.addEventListener('pointerdown', onDone);
    window.addEventListener('keydown', onDone);
    return () => {
      window.clearTimeout(limit);
      window.removeEventListener('pointerdown', onDone);
      window.removeEventListener('keydown', onDone);
    };
  }, [home, visible, tag, dismissed, onDone]);

  return (
    <Dialog open={Boolean(tag) && !dismissed} onOpenChange={(open) => !open && setDismissed(true)}>
      <DialogContent size="sm" hideClose onCloseAutoFocus={() => dismissed && onDone()}>
        <DialogHeader>
          <DialogTitle>{release ? `${orbisRelease(release.tag)} is available` : 'Orbis update'}</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          Your setup is saved. Download the update now or find it later in Updates. You’ll confirm before Orbis restarts.
        </DialogDescription>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setDismissed(true)}>
            Not now
          </Button>
          <Button
            type="button"
            intent="primary"
            onClick={() => {
              setDismissed(true);
              download();
              void navigate('/updates');
            }}
          >
            Download now
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
