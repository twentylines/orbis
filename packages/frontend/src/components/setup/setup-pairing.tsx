import type { ClusterPairingRequest, ClusterPairingRequests } from '@runtipi/common/schemas/cluster';
import { useQuery } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ServerPicture } from '@/components/server-mark/server-picture';
import { clusterRequest } from '@/desktop/cluster';
import { readNearbyVisibility, setNearbyVisibility } from '@/components/nearby-servers/nearby-visibility-toggle';
import type { Picture } from './setup-looks';
import { bouncy, setupStill } from './setup-motion';

export type Paired = { name: string; picture: Picture };
const path = '/pairing/requests';
const running = ({ status }: ClusterPairingRequest) => status === 'awaiting-approval' || status === 'approved';
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : 'This did not work');
const usual: Picture = { device: 'server', colour: 'slate' };

/** While this is open, the server shows itself on the network under the name and picture chosen in the setup. */
function useShown(name: string, picture: Picture) {
  const chosen = useRef({ name, picture });
  const [shown, setShown] = useState<{ ready: boolean; nearby: boolean; error: string }>({ ready: false, nearby: true, error: '' });
  useEffect(() => {
    const stop = new AbortController();
    let opened = false;
    const show = async () => {
      const { name, picture } = chosen.current;
      await clusterRequest('/server-name', 'PUT', { name });
      const { localId } = await clusterRequest<{ localId: string }>('');
      await clusterRequest(`/servers/${encodeURIComponent(localId)}/look`, 'PUT', { look: { kind: 'device', ...picture } });
      if (stop.signal.aborted) return;
      setShown({ ready: true, nearby: true, error: '' });
      const nearby = await readNearbyVisibility(stop.signal);
      if (nearby.available && !nearby.enabled) {
        opened = true;
        await setNearbyVisibility(true);
        if (stop.signal.aborted) void setNearbyVisibility(false).catch(() => undefined);
      }
      return nearby.available;
    };
    show().then(
      (nearby) => {
        if (!stop.signal.aborted) setShown({ ready: true, nearby: nearby === true, error: '' });
      },
      (error) => {
        if (!stop.signal.aborted) setShown((current) => ({ ...current, nearby: false, error: current.ready ? '' : reasonOf(error) }));
      },
    );
    return () => {
      stop.abort();
      if (opened) void setNearbyVisibility(false).catch(() => undefined);
    };
  }, []);
  return shown;
}

function Two({ name, picture, other, state }: { name: string; picture: Picture; other?: Paired | undefined; state: 'wait' | 'ask' | 'done' }) {
  const row = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (setupStill() || !row.current) return;
    const [first, last] = [row.current.firstElementChild, row.current.lastElementChild];
    if (state === 'done') {
      first?.animate([{ translate: '-62px 0' }, { translate: '0 0' }], { duration: 760, easing: bouncy });
      last?.animate([{ translate: '62px 0' }, { translate: '0 0' }], { duration: 760, easing: bouncy });
    } else if (state === 'ask')
      last?.querySelector('svg')?.animate(
        [
          { opacity: 0, scale: 0.3 },
          { opacity: 1, offset: 0.3 },
          { opacity: 1, scale: 1 },
        ],
        { duration: 700, easing: bouncy },
      );
  }, [state]);
  return (
    <div ref={row} className="setup-two" data-state={state}>
      <div>
        <i>
          <ServerPicture {...picture} />
        </i>
        <span>{name}</span>
      </div>
      {state === 'done' ? null : (
        <b aria-hidden="true">
          <u />
          <u />
          <u />
          <u />
          <u />
        </b>
      )}
      <div>
        <i>{other ? <ServerPicture {...other.picture} /> : null}</i>
        <span>{other?.name}</span>
      </div>
    </div>
  );
}

function Digits({ value }: { value: string }) {
  const row = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (setupStill()) return;
    [...(row.current?.children ?? [])].forEach((digit, index) => {
      digit.animate(
        [
          { opacity: 0, translate: '0 18px', scale: 0.6 },
          { opacity: 1, offset: 0.3 },
          { opacity: 1, translate: '0 0', scale: 1 },
        ],
        { duration: 620, delay: 120 + index * 55, easing: bouncy, fill: 'backwards' },
      );
    });
  }, []);
  return (
    <div ref={row} className="setup-digits" role="img" aria-label={`Number ${[...value].join(' ')}`}>
      {[...value].map((digit, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Digits never move.
        <b key={index}>{digit}</b>
      ))}
    </div>
  );
}

export function SetupPairing({
  name,
  picture,
  password,
  onBack,
  onPaired,
}: {
  name: string;
  picture: Picture;
  /** Typed a moment ago in the first card. Nothing after a reload. */
  password: string;
  onBack: () => void;
  onPaired: (other: Paired) => void;
}) {
  const shown = useShown(name, picture);
  const requests = useQuery({
    queryKey: ['setup-pairing'],
    queryFn: () => clusterRequest<ClusterPairingRequests>(path),
    enabled: shown.ready,
    refetchInterval: 2000,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const [followed, setFollowed] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const own = requests.data?.incoming.find(({ id }) => id === followed);
  const job = own && (running(own) || own.status === 'complete') ? own : requests.data?.incoming.find(running);
  const id = job?.id;
  useEffect(() => {
    if (!id) return;
    setFollowed(id);
    setError('');
  }, [id]);
  const done = useRef(onPaired);
  done.current = onPaired;
  const other = job ? { name: job.name, picture: usual } : undefined;
  const complete = job?.status === 'complete' ? job.name : '';
  useEffect(() => {
    if (!complete) return;
    const timer = setTimeout(() => done.current({ name: complete, picture: usual }), 1500);
    return () => clearTimeout(timer);
  }, [complete]);

  const send = async (suffix: string, body: object) => {
    setBusy(true);
    setError('');
    try {
      await clusterRequest(path + suffix, 'POST', body);
      await requests.refetch();
    } catch (reason) {
      setError(reasonOf(reason));
    } finally {
      setBusy(false);
    }
  };
  const ended = own && !running(own) && own.status !== 'complete' ? own.message : '';
  const trouble = error || shown.error || requests.error?.message || (job ? '' : ended);
  const problem = trouble ? (
    <p className="setup-pop-problem" role="alert">
      {trouble}
    </p>
  ) : null;
  const step = (key: string, title: string, content: ReactNode) => (
    <div key={key} className="setup-pop-step">
      <h3>{title}</h3>
      {content}
    </div>
  );

  if (complete && other) return step('done', `Paired with ${other.name}`, <Two name={name} picture={picture} other={other} state="done" />);
  if (!job || !other)
    return step(
      'wait',
      'Pair with another server',
      <>
        <Two name={name} picture={picture} state="wait" />
        <p>
          On the other server, go to Settings, Cluster, Pair a server{shown.nearby ? ` and choose ${name}.` : `. The address is ${location.host}.`}
        </p>
        {problem}
        <div className="setup-pop-buttons">
          <button type="button" ref={(button) => button?.focus({ preventScroll: true })} onClick={onBack}>
            Cancel
          </button>
        </div>
      </>,
    );
  const approved = job.status === 'approved';
  const approve = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const typed = String(new FormData(event.currentTarget).get('password') ?? '');
    if (!password && !typed) return setError('Your password is missing');
    void send(`/incoming/${job.id}/approve`, { digits: job.digits, password: password || typed });
  };
  return step(
    'ask',
    `${other.name} wants to manage this server`,
    <form onSubmit={approve}>
      <Two name={name} picture={picture} other={other} state="ask" />
      <Digits value={job.digits} />
      <p data-centre="">{approved ? `Waiting for ${other.name}` : `${other.name} must show the same number.`}</p>
      {password || approved ? null : (
        <input
          className="setup-pop-field"
          name="password"
          type="password"
          placeholder="Your password"
          aria-label="Your password"
          autoComplete="current-password"
        />
      )}
      {problem}
      <div className="setup-pop-buttons">
        <button type="button" disabled={busy} onClick={() => void send(`/incoming/${job.id}/cancel`, {}).then(onBack)}>
          {approved ? 'Cancel' : 'Decline'}
        </button>
        {approved ? null : (
          <button type="submit" data-main="" disabled={busy} aria-busy={busy}>
            Numbers match
          </button>
        )}
      </div>
    </form>,
  );
}
