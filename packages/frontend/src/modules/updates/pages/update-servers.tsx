import { useEffect, useRef, useState } from 'react';
import { ServerMark } from '@/components/server-mark/server-mark';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { ProgressNumber } from '@/components/progress-number/progress-number';
import { useCoast } from '@/components/recovery-progress/restore-flight';
import { useCluster } from '@/desktop/cluster';
import { needsScroll } from '@/desktop/server-arrangement';
import { ServerList } from '@/desktop/server-cards';
import { ServerStrip } from '@/desktop/server-strip';
import { useThemed } from '@/modules/themes/theme-box';
import { OperatingSystemArtwork } from './operating-system-artwork';
import { listed } from './update-question';
import type { UpdateWay } from './update-way';
import './update-servers.css';

/** What waits on one server, for its card. */
export type ServerUpdates = {
  id: string;
  name: string;
  os?: string;
  state: 'online' | 'updating' | 'offline' | 'checking';
  /** Replaces the usual words of the state. */
  label?: string;
  /** How far Orbis is with its own update. */
  way?: UpdateWay;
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
  if (server.state === 'updating') return server.way && server.label ? server.label : 'Updating';
  if (server.state === 'offline') return server.label === 'Suspended' ? 'Suspended' : 'Offline';
  if (checking || server.state === 'checking') return (!checking && server.label) || 'Checking';
  if (server.failed) return 'Last update failed';
  const waiting = updatesOf(server);
  return waiting ? many(waiting, 'update') : server.unchecked ? 'Couldn’t check' : 'Up to date';
}

/** One row on every screen: the chosen card opens to what waits there. */
export const arrange = (count: number) => (width: number) => {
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

/** The way to the end of an update. It stands full for a moment when the server is back. */
function useWay({ way, state, failed }: ServerUpdates) {
  const at = useCoast(way?.at ?? 0, Boolean(way), way?.to);
  const running = useRef(false);
  const [done, setDone] = useState(false);
  const back = state === 'online' && !failed;
  useEffect(() => {
    if (way) running.current = true;
    else if (running.current && state !== 'checking') {
      running.current = false;
      setDone(back);
    }
  }, [way, state, back]);
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), 1400);
    return () => window.clearTimeout(timer);
  }, [done]);
  return way ? at * 100 : done ? 100 : undefined;
}

/** Words that change: the new ones come up from below while the old ones leave. */
function Swap({ text }: { text: string }) {
  const [shown, setShown] = useState({ text, old: '', turn: 0 });
  if (shown.text !== text) setShown({ text, old: shown.text, turn: shown.turn + 1 });
  return (
    <span key={shown.turn} className="update-swap" data-old={shown.turn ? shown.old : undefined}>
      <span>{text}</span>
    </span>
  );
}

type CardProps = { server: ServerUpdates; checking: boolean; chosen: boolean; onChoose: () => void };
function ServerCard({ server, checking, chosen, onChoose }: CardProps) {
  const way = useWay(server);
  const words = way === 100 ? 'Updated' : wordsOf(server, checking);
  const quiet = checking || server.state !== 'online' || server.failed;
  const waiting = updatesOf(server);
  const sum = {
    words,
    more: quiet
      ? server.state === 'offline' || server.label === words
        ? ''
        : (server.label ?? '')
      : waiting
        ? whatWaits(server)
        : whenChecked(server.checkedAt),
  };
  // Both sides of the card stay while one makes room for the other.
  const before = useRef(sum);
  const last = useRef<{ words: string; way: number }>(undefined);
  if (way === undefined) before.current = sum;
  else last.current = { words, way };
  const shown = last.current;
  const said = way === undefined ? (server.label ?? words) : `${words}, ${Math.floor(way)}%`;
  return (
    // biome-ignore lint/a11y/useSemanticElements: A card holds more than a native radio can.
    <button
      type="button"
      role="radio"
      part="card"
      className="server-card update-server"
      aria-checked={chosen}
      data-chosen={chosen || undefined}
      aria-label={`${server.name}, ${said}${!quiet && waiting ? `: ${whatWaits(server)}` : ''}`}
      data-away={server.state === 'offline' || undefined}
      data-new={(!quiet && waiting > 0) || undefined}
      data-failed={(server.failed && !checking && server.state === 'online') || undefined}
      data-way={way === undefined ? undefined : ''}
      tabIndex={chosen ? 0 : -1}
      onClick={onChoose}
    >
      <span className="update-server-logo" aria-hidden="true">
        <ServerMark id={server.id} instead={server.os ? <OperatingSystemArtwork compact name={server.os} /> : undefined} />
      </span>
      <span className="update-server-name">
        <strong>
          <WrapWords text={server.name} />
        </strong>
        <small className="update-server-words">
          <Swap text={words} />
          {way === undefined ? null : (
            <>
              {' '}
              <ProgressNumber value={way} />
            </>
          )}
        </small>
        <small className="update-server-os">{server.os || (server.state === 'offline' && server.label !== words ? server.label : '')}</small>
      </span>
      <span className="update-server-sum" aria-hidden={way === undefined ? undefined : true}>
        <b>
          <Swap text={before.current.words} />
        </b>
        <small data-empty={before.current.more ? undefined : ''}>
          <Swap text={before.current.more} />
        </small>
      </span>
      {shown ? (
        <span className="update-server-way" aria-hidden="true">
          <span>
            <small>
              <Swap text={shown.words} />
            </small>
            <b>
              <ProgressNumber value={shown.way} />
            </b>
          </span>
          <i>
            <i style={{ width: `${shown.way}%` }} />
          </i>
        </span>
      ) : null}
    </button>
  );
}

/** Chooses the server the page is about. */
export function UpdateServers({ servers, checking }: { servers: ServerUpdates[]; checking: boolean }) {
  const { selectedId, select } = useCluster();
  if (useThemed() || servers.length < 2 || !select) return null;
  return (
    <div className="update-servers">
      <ServerStrip label="Server" index={servers.findIndex(({ id }) => id === selectedId)} count={servers.length} arrange={arrange(servers.length)}>
        {servers.map((server) => (
          <ServerCard key={server.id} server={server} checking={checking} chosen={server.id === selectedId} onChoose={() => select(server.id)} />
        ))}
      </ServerStrip>
    </div>
  );
}
