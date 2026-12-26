import { Suspense, lazy, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useDebounce } from '@uidotdev/usehooks';
import { clusterRequest, type ClusterServer } from '@/desktop/cluster';
import { useWindowVisible } from '@/desktop/window-visibility';
import { continueLog, type LogLines } from './continue-log';

const LogsTerminal = lazy(() => import('@/components/logs-terminal/logs-terminal').then((module) => ({ default: module.LogsTerminal })));

export function PairedAppLogs({ server, urn }: { server: ClusterServer; urn: string }) {
  const visible = useWindowVisible();
  const queryClient = useQueryClient();
  const [maxLines, setMaxLines] = useState(300);
  const lines = useDebounce(maxLines, 500);
  const queryKey = ['cluster-server', server.id, 'logs', urn, lines];
  const log = useQuery({
    queryKey,
    queryFn: async () => {
      const answer = await clusterRequest<{ lines: string[]; truncated: boolean }>(`/servers/${encodeURIComponent(server.id)}/command`, 'POST', {
        action: 'app-logs',
        payload: { urn, lines },
      });
      const previous = queryClient.getQueryData<{ logs: LogLines }>(queryKey);
      return { logs: continueLog(previous?.logs ?? [], answer.lines), truncated: answer.truncated };
    },
    enabled: visible,
    refetchInterval: visible ? 5000 : false,
    refetchIntervalInBackground: false,
    placeholderData: keepPreviousData,
    gcTime: 0,
    retry: false,
  });
  const logs = log.data?.logs ?? [];
  return (
    <Suspense fallback={<output>Loading container logs…</output>}>
      <div part="card" className="card">
        <div className="card-body">
          <output className="app-log-connection">
            {log.error
              ? log.error.message
              : log.data
                ? `Container output from ${server.name}${log.data.truncated ? '. This log is long, so only its newest part is shown.' : ''}`
                : 'Loading container logs…'}
          </output>
          {log.data && !logs.length ? <p className="app-panel-caption">Waiting for container output.</p> : null}
          {log.data ? (
            <LogsTerminal
              logs={logs}
              maxLines={maxLines}
              onMaxLinesChange={setMaxLines}
              filename={`orbis-${`${server.name}-${urn}`.replace(/[^a-z0-9._-]+/gi, '-')}.log`}
            />
          ) : null}
        </div>
      </div>
    </Suspense>
  );
}
