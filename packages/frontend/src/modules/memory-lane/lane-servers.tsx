import '@/modules/updates/pages/update-servers.css';
import { useQueries } from '@tanstack/react-query';
import { ServerMark } from '@/components/server-mark/server-mark';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { useAppContext } from '@/context/app-context';
import { useCluster } from '@/desktop/cluster';
import { useDesktopDisplay } from '@/desktop/preferences';
import { awayWords, type ServerState, useServerStates } from '@/desktop/server-state';
import { ServerCard, ServerStrip } from '@/desktop/server-strip';
import { WakeServer } from '@/desktop/wake-server';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useThemed } from '@/modules/themes/theme-box';
import { arrange, ThemedServerList } from '@/modules/updates/pages/update-servers';
import type { HistorySnapshot } from '../history/history-api';
import { historyQuery } from '../history/use-history';
import { ago } from './lane-words';

type Brief = { words: string; more?: string; bad?: boolean; away?: boolean };

/** How the backups of one server are doing, in a few words. */
export function briefOf(history: HistorySnapshot | undefined, failed: boolean, state?: ServerState): Brief {
  if (failed) return { words: awayWords(state), away: true };
  if (!history) return { words: 'Checking' };
  if (!history.available) return { words: 'Older Orbis' };
  const { run, restore, place, moments, locked, problem } = history;
  const share = (percent: number | null) => (percent === null ? '' : ` ${Math.floor(percent)}%`);
  if (run?.status === 'running') return { words: `Backing up${share(run.percent)}` };
  if (restore?.status === 'running') return { words: `Restoring${share(restore.percent)}` };
  if (locked) return { words: 'Locked', bad: true };
  if (place.state === 'wrong') return { words: 'Wrong disk', bad: true };
  if (place.state === 'full') return { words: 'Disk full', bad: true };
  if (run?.status === 'failed') return { words: 'Backup failed', bad: true };
  if (place.state === 'away') return { words: 'Disk away', bad: true };
  if (problem) return { words: 'Needs attention', bad: true };
  const last = moments[0];
  if (!last) return { words: 'No backup yet' };
  const when = ago(last.at);
  return { words: when.charAt(0).toUpperCase() + when.slice(1), more: 'Last backup' };
}

/** Chooses the server whose backups the page is about. */
export function LaneServers() {
  const { data, selectedId, select } = useCluster();
  const { preferences } = useDesktopDisplay();
  const operator = useAppContext().user?.operator === true;
  const visible = useWindowVisible();
  const themed = useThemed();
  const servers = data?.servers ?? [];
  const many = servers.length > 1 && Boolean(select);
  const states = useServerStates(many && !themed ? servers : []);
  const histories = useQueries({
    queries: servers.map((server) => historyQuery(visible && operator && many && !themed, server.local ? undefined : server.id)),
  });
  if (!many) return null;
  if (themed) return <ThemedServerList />;
  return (
    <ServerStrip label="Server" index={servers.findIndex(({ id }) => id === selectedId)} count={servers.length} arrange={arrange(servers.length)}>
      {servers.map((server, at) => {
        const { words, more, bad, away } = briefOf(histories[at]?.data, histories[at]?.isError === true, states[at]);
        const name = server.local ? preferences.serverName : server.name;
        const chosen = server.id === selectedId;
        return (
          <ServerCard
            key={server.id}
            label={`${name}, ${more ? `${more} ` : ''}${words}`}
            chosen={chosen}
            onChoose={() => select?.(server.id)}
            wake={<WakeServer id={server.id} name={name} suspended={states[at]?.label === 'Suspended'} />}
            data-away={away || undefined}
            data-failed={bad || undefined}
          >
            <span className="update-server-logo" aria-hidden="true">
              <ServerMark id={server.id} />
            </span>
            <span className="update-server-name" aria-hidden="true">
              <strong>
                <WrapWords text={name} />
              </strong>
              <small className="update-server-words">{words}</small>
              <small className="update-server-os">{server.local ? 'This server' : 'Paired'}</small>
            </span>
            <span className="update-server-sum" aria-hidden="true">
              <b>{words}</b>
              <small data-empty={more ? undefined : ''}>{more}</small>
            </span>
          </ServerCard>
        );
      })}
    </ServerStrip>
  );
}
