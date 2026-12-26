import { readCachedAppearance } from '@/desktop/appearance-cache';
import { leaveForGood } from '@/lib/departure';
import { orbisAnswers } from '@/lib/orbis-answers';
import { RecoveryScene } from '@/components/recovery-progress/recovery-scene';
import { useThemed } from '@/modules/themes/theme-box';
import { drawsCover, currentCover, rememberArrival, useSessionCover } from '@/modules/themes/session/session-cover';
import { useEffect, useState } from 'react';
import './sentinel-shutdown.css';

type State = 'stopping' | 'offline' | 'review';

// Only the initiating Sentinel tab may close. Other tabs stay on the offline screen.
export function SentinelShutdown({ host, closeTab = false }: { host: boolean; closeTab?: boolean }) {
  const [state, setState] = useState<State>('stopping');
  const themed = useThemed();
  const [preset] = useState(() => readCachedAppearance().preset);
  useEffect(() => {
    const controller = new AbortController();
    const deadline = Date.now() + 90_000;
    let misses = 0;
    let timer: number;
    async function check() {
      try {
        const response = await fetch('/api/health', {
          method: 'HEAD',
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
        });
        misses = [502, 503, 504].includes(response.status) ? misses + 1 : 0;
      } catch (error) {
        misses = error instanceof TypeError ? misses + 1 : 0;
      }
      if (controller.signal.aborted) return;
      if (!navigator.onLine) misses = 0;
      if (misses >= 2) {
        setState('offline');
        if (closeTab && preset !== 'graphite') window.close();
        return;
      }
      if (Date.now() >= deadline) {
        setState('review');
        return;
      }
      timer = window.setTimeout(check, 1200);
    }
    timer = window.setTimeout(check, 2400);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [preset, closeTab]);

  useSessionCover(
    state === 'review'
      ? null
      : {
          template: 'shutdown',
          reason: 'off',
          target: host ? 'server' : 'orbis',
          over: state === 'offline',
          step: state === 'offline' ? (host ? 'Server offline' : 'Orbis is offline') : host ? 'Shutting down the server' : 'Shutting down Orbis',
        },
  );
  // A theme says that Orbis comes back by itself. The screen of Orbis only tells how.
  useEffect(() => {
    const cover = currentCover();
    if (state !== 'offline' || !cover || !drawsCover(cover)) return;
    const stop = new AbortController();
    const look = async () => {
      const answers = await orbisAnswers(stop.signal);
      if (stop.signal.aborted) return;
      if (!answers) return void window.setTimeout(look, 3000);
      rememberArrival({ reason: 'off' });
      leaveForGood();
      window.location.reload();
    };
    window.setTimeout(look, 3000);
    return () => stop.abort();
  }, [state]);

  const title = host ? 'Shutting down the server' : 'Shutting down Orbis';
  if (themed && state === 'review')
    return (
      <RecoveryScene
        title="Shutdown unconfirmed"
        variant="restart"
        active={false}
        actions={
          <a part="button" className="btn" href="/recovery/">
            Return to Sentinel
          </a>
        }
      />
    );
  return (
    <section part="shutdown" className="sentinel-shutdown" data-state={state} data-theme={preset} aria-live="polite">
      <svg part="shutdown.icon" viewBox="0 0 160 160" fill="none" stroke="currentColor" aria-hidden="true">
        <g className="shutdown-orbit">
          <circle cx="80" cy="80" r="72" pathLength="120" strokeDasharray=".2 1.8" strokeWidth="5" opacity=".38" />
          <circle cx="80" cy="80" r="60" opacity=".18" />
          <circle cx="80" cy="80" r="60" pathLength="100" strokeDasharray="12 38" strokeWidth="2" strokeLinecap="round" />
          <circle cx="140" cy="80" r="3" fill="currentColor" />
          <circle cx="20" cy="80" r="3" fill="currentColor" />
        </g>
        <path d="M80 56v23 M66 64a22 22 0 1 0 28 0" strokeWidth="4" strokeLinecap="round" />
      </svg>
      <h1 part="shutdown.title">
        {state === 'offline' ? (host ? 'Server offline' : 'Orbis is offline') : state === 'review' ? 'Shutdown unconfirmed' : title}
      </h1>
      {state === 'offline' && !host ? (
        <p part="shutdown.text">
          Run <code>orbis</code> in the server’s terminal to use Orbis again.
        </p>
      ) : null}
      {state === 'review' ? (
        <a part="link" href="/recovery/">
          Return to Sentinel
        </a>
      ) : null}
    </section>
  );
}
