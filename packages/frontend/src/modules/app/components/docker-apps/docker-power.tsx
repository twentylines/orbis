import './docker-power.css';
import { useEffect } from 'react';
import toast from 'react-hot-toast';
import type { DockerApp, DockerApps } from '@runtipi/common/schemas';
import { IconPlayerPlay, IconPlayerStop, IconRefresh, IconLoader2 } from '@tabler/icons-react';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { dockerAppsKey } from '@/desktop/docker-inventory';

export { dockerAppsKey };

type PowerAction = 'start' | 'stop' | 'restart';
export function DockerPower({ app, disabled, manage }: { app: DockerApp; disabled?: boolean; manage?: boolean }) {
  const mutationKey = ['docker-power', app.powerKey];
  const [active] = useMutationState({ filters: { mutationKey, status: 'pending' }, select: (mutation) => mutation.state.variables as PowerAction });
  const client = useQueryClient();
  const power = useMutation({
    meta: { invalidates: false },
    mutationKey,
    retry: false,
    mutationFn: async (action: PowerAction) => {
      const response = await dashboardFetch(`/api/docker-apps/${encodeURIComponent(app.id)}/power`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, powerKey: app.powerKey }),
      });
      if (!response.ok) {
        const answer = (await response.json().catch(() => null)) as { message?: string } | null;
        throw new Error(answer?.message || 'Docker did not answer. Try again.');
      }
      return (await response.json()) as DockerApp;
    },
    onSuccess: async (result) => {
      await client.cancelQueries({ queryKey: dockerAppsKey });
      client.setQueryData<DockerApps>(
        dockerAppsKey,
        (current) =>
          current && {
            ...current,
            apps: current.apps.map((item) => (item.powerKey === result.powerKey ? result : item)),
          },
      );
    },
    onError: (error) => toast.error(error.message),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: dockerAppsKey });
      void client.invalidateQueries({ queryKey: ['container-telemetry'] });
    },
  });
  const { isError, reset } = power;
  useEffect(() => {
    if (!isError) return;
    const timer = setTimeout(reset, 3000);
    // The action already started its own status check in onSettled. Clear
    // feedback on the next inventory refresh, even if that request fails.
    const cache = client.getQueryCache();
    const inventory = cache.find({ queryKey: dockerAppsKey });
    const unsubscribe = cache.subscribe((event) => {
      if (event.type === 'updated' && event.query === inventory && event.action.type === 'fetch') reset();
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [client, isError, reset]);
  if (!app.powerKey) return null;
  const actions: PowerAction[] = [];
  if (app.containers.some((item) => ['created', 'exited', 'paused'].includes(item.state))) actions.push('start');
  if (app.running || app.containers.some((item) => item.state === 'restarting')) actions.push('stop');
  if (manage && app.containers.every((item) => item.state === 'running')) actions.push('restart');
  const busy = active ?? (power.isPending ? power.variables : undefined);
  if (busy && !actions.includes(busy) && (manage || busy !== 'restart')) actions.splice(0, actions.length, busy);
  return (
    <div className="docker-power">
      {actions.map((action) => {
        const starting = action === 'start';
        const pending = busy === action;
        const failed = !busy && isError && power.variables === action;
        const label =
          action === 'restart' ? 'Restart' : starting ? (app.containers.every((item) => item.state === 'paused') ? 'Resume' : 'Start') : 'Stop';
        const Icon = action === 'restart' ? IconRefresh : starting ? IconPlayerPlay : IconPlayerStop;
        return (
          <button
            part="button"
            type="button"
            className="btn quiet"
            key={actions.length === 1 ? 'power' : action}
            aria-label={failed ? `Error. Retry ${label.toLowerCase()} ${app.name}` : `${label} ${app.name}`}
            data-error={failed || undefined}
            aria-busy={pending}
            disabled={disabled || !!busy}
            onClick={() => power.mutate(action)}
          >
            {pending ? <IconLoader2 className="docker-busy" size={16} aria-hidden="true" /> : <Icon size={16} aria-hidden="true" />}
            <span className="orbis-control-label">{label}</span>
            {failed ? <span role="alert">Error</span> : null}
          </button>
        );
      })}
    </div>
  );
}
