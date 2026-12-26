import { Suspense, lazy } from 'react';
import { useLogLines } from '@/components/logs-terminal/use-log-lines';

const LogsTerminal = lazy(() => import('@/components/logs-terminal/logs-terminal').then((module) => ({ default: module.LogsTerminal })));

export const AppLogs = ({ appUrn }: { appUrn: string }) => {
  const { status, terminal } = useLogLines('app-logs', { appUrn });

  return (
    <Suspense fallback={<output>Loading container logs…</output>}>
      <div part="card" className="card">
        <div className="card-body">
          <output className="app-log-connection">
            {status === 'connected'
              ? 'Live container output'
              : status === 'reconnecting'
                ? 'Connection interrupted. Reconnecting…'
                : status === 'disconnected'
                  ? 'Container logs disconnected. Focus this window or reconnect to the network to retry.'
                  : 'Connecting to container logs…'}
          </output>
          {status === 'connected' && !terminal.logs.length ? <p className="app-panel-caption">Waiting for container output.</p> : null}
          <LogsTerminal {...terminal} filename={`orbis-${appUrn.replace(/[^a-z0-9._-]+/gi, '-')}.log`} />
        </div>
      </div>
    </Suspense>
  );
};
