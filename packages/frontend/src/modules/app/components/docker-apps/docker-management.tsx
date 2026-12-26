import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { IconLoader2, IconRefresh } from '@tabler/icons-react';
import type { DockerApp } from '@runtipi/common/schemas';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { useContainerTelemetry } from '@/desktop/containers';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { DockerPower } from './docker-power';

export function DockerManagement({ app, onClose }: { app: DockerApp; onClose: () => void }) {
  const [containerId, select] = useState(app.containers[0]?.id);
  const container = app.containers.find((item) => item.id === containerId);
  const metrics = useContainerTelemetry();
  const reading = metrics.data?.containers.find((item) => item.id === containerId);
  const logs = useQuery({
    queryKey: ['docker-app-log', app.powerKey, containerId],
    enabled: false,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await dashboardFetch(`/api/docker-apps/${app.id}/logs`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ containerId, powerKey: app.powerKey }),
      });
      if (!response.ok) throw new Error('Logs unavailable');
      return response.json() as Promise<{ text: string }>;
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <PressedDialogContent className="docker-app-removal docker-management" size="md">
        <DialogHeader>
          <DialogTitle>
            <span className="docker-app-identifier">{app.name}</span>
          </DialogTitle>
          <DialogDescription>
            {app.running} of {app.containers.length} running
          </DialogDescription>
        </DialogHeader>
        <div className="docker-app-removal-scroll">
          <DockerPower app={app} manage />
          {app.containers.length > 1 ? (
            <label className="docker-container-choice">
              Container
              <select value={containerId} onChange={(event) => select(event.target.value)}>
                {app.containers.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <dl className="docker-live">
            <div>
              <dt>Status</dt>
              <dd>{container?.state === 'exited' || container?.state === 'created' ? 'Stopped' : container?.state}</dd>
            </div>
            <div>
              <dt>CPU</dt>
              <dd>{reading?.cpuPercent != null && container?.state === 'running' ? `${reading.cpuPercent.toFixed(1)}%` : '—'}</dd>
            </div>
            <div>
              <dt>Memory</dt>
              <dd>{reading?.memoryBytes != null && container?.state === 'running' ? `${(reading.memoryBytes / 1048576).toFixed(1)} MiB` : '—'}</dd>
            </div>
          </dl>
          <p className="docker-image">{container?.image}</p>
          <Button className="docker-log-action" disabled={logs.isFetching} aria-busy={logs.isFetching} onClick={() => void logs.refetch()}>
            {logs.isFetching ? <IconLoader2 className="docker-busy" size={16} aria-hidden="true" /> : <IconRefresh size={16} aria-hidden="true" />}
            {logs.data ? 'Refresh logs' : 'View logs'}
          </Button>
          {logs.isError ? <p role="alert">Docker couldn’t read the logs for this container.</p> : null}
          {logs.data ? <pre className="docker-log">{logs.data.text.trimEnd() || 'No output yet.'}</pre> : null}
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </PressedDialogContent>
    </Dialog>
  );
}
