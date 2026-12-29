import { IconServer } from '@tabler/icons-react';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { useCluster } from '@/desktop/cluster';
import { needsScroll } from '@/desktop/server-arrangement';
import { ServerList } from '@/desktop/server-cards';
import { ServerStrip } from '@/desktop/server-strip';
import { useThemed } from '@/modules/themes/theme-box';
import { OperatingSystemArtwork } from './operating-system-artwork';
import { listed } from './update-question';
import './update-servers.css';

/** What waits on one server, for its card. */
export type ServerUpdates = {
  id: string;
  name: string;
  os?: string;
  state: 'online' | 'updating' | 'offline' | 'checking';
  /** Replaces the usual words of the state. */
  label?: string;
  failed?: boolean;
  unchecked?: boolean;
  orbis: number;
  system: number;
  apps: number;
  themes: number;
  checkedAt?: string;
};

const many = (number: number, one: string) => `${number} ${one}${number === 1 ? '' : 's'}`;
export const updatesOf = ({ orbis, system, apps, themes }: ServerUpdates) => orbis + system + apps + themes;

/** Which kinds wait, as a sentence. */
export function whatWaits({ orbis, system, apps, themes }: ServerUpdates) {
  const text = listed([
    ...(orbis ? ['Orbis'] : []),
    ...(system ? ['system'] : []),
    ...(apps ? [many(apps, 'app')] : []),
    ...(themes ? [many(themes, 'theme')] : []),
  ]);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function whenChecked(checkedAt: string | undefined, now = new Date()) {
  const date = checkedAt ? new Date(checkedAt) : undefined;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toDateString() === now.toDateString()
    ? `Checked at ${date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`
    : `Checked on ${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
}

function wordsOf(server: ServerUpdates, checking: boolean) {
  if (server.state === 'updating') return 'Updating';
  if (server.state === 'offline') return 'Offline';
  if (checking || server.state === 'checking') return 'Checking';
  if (server.failed) return 'Last update failed';
  const waiting = updatesOf(server);
  return waiting ? many(waiting, 'update') : server.unchecked ? 'Couldn’t check' : 'Up to date';
}

/** One row on every screen: the chosen card opens to what waits there. */
const arrange = (count: number) => (width: number) => {
  const narrow = width < 560;
  const [open, closed] = narrow ? [232, 112] : [400, 156];
  return { look: 'updates', narrow, scroll: needsScroll(count, width, open, closed), open, closed };
};

/** A theme draws the page itself, so the list to choose a server from stands in the parts it shows. */
export function ThemedServerList() {
  const { data, selectedId, select } = useCluster();
  if ((data?.servers.length ?? 0) < 2 || !select) return null;
  return <ServerList label="Server" selectedId={selectedId} onSelect={select} />;
}

/** Chooses the server the page is about. */
export function UpdateServers({ servers, checking }: { servers: ServerUpdates[]; checking: boolean }) {
  const { selectedId, select } = useCluster();
  if (useThemed() || servers.length < 2 || !select) return null;
  return (
    <div className="update-servers">
      <ServerStrip label="Server" index={servers.findIndex(({ id }) => id === selectedId)} count={servers.length} arrange={arrange(servers.length)}>
        {servers.map((server) => {
          const words = wordsOf(server, checking);
          const quiet = checking || server.state !== 'online' || server.failed;
          const waiting = updatesOf(server);
          return (
            // biome-ignore lint/a11y/useSemanticElements: A card holds more than a native radio can.
            <button
              key={server.id}
              type="button"
              role="radio"
              part="card"
              className="server-card update-server"
              aria-checked={server.id === selectedId}
              data-chosen={server.id === selectedId || undefined}
              aria-label={`${server.name}, ${server.label ?? words}${!quiet && waiting ? `: ${whatWaits(server)}` : ''}`}
              data-away={server.state === 'offline' || undefined}
              data-new={(!quiet && waiting > 0) || undefined}
              data-failed={(server.failed && !checking && server.state === 'online') || undefined}
              tabIndex={server.id === selectedId ? 0 : -1}
              onClick={() => select(server.id)}
            >
              <span className="update-server-logo" aria-hidden="true">
                {server.os ? <OperatingSystemArtwork compact name={server.os} /> : server.state === 'checking' ? null : <IconServer stroke={1.5} />}
              </span>
              <span className="update-server-name">
                <strong>
                  <WrapWords text={server.name} />
                </strong>
                <small className="update-server-words">{words}</small>
                <small className="update-server-os">{server.os || (server.state === 'offline' ? server.label : '')}</small>
              </span>
              <span className="update-server-sum">
                <b>{words}</b>
                <small>
                  {quiet ? (server.state === 'offline' ? '' : (server.label ?? '')) : waiting ? whatWaits(server) : whenChecked(server.checkedAt)}
                </small>
              </span>
            </button>
          );
        })}
      </ServerStrip>
    </div>
  );
}
