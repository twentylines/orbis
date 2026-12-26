import { coreJobIsActive, type CoreUpdateStatus } from '@/desktop/core-update-state';
import { leaveForGood } from '@/lib/departure';
import { orbisAnswers } from '@/lib/orbis-answers';
import { openSuspensionScreen } from '@/lib/suspension';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { sentinelReason, sentinelRequest } from '@/modules/settings/containers/sentinel-access';
import { noteAsleep, showOrbisOnce } from '../loader/saved-look';
import { openCover, rememberArrival } from './session-cover';

const every = 1500;
const patience = 20_000;
const slow = 'This is taking longer than usual. Your apps are still running.';

/** Orbis sleeps, and this page stays to show it. Everything it needs is loaded already, and Sentinel answers the two questions it has. */
export function showSuspended() {
  const stop = new AbortController();
  const { signal } = stop;
  let asked = 0;
  let overdue: number | undefined;
  noteAsleep(true);
  const leave = () => {
    stop.abort();
    cover.end();
    openSuspensionScreen();
  };
  const cover = openCover(
    { template: 'shutdown', reason: 'suspend', target: 'orbis', step: 'Orbis is suspended', over: true, wake: () => void wake() },
    () => {
      showOrbisOnce();
      leave();
    },
  );
  signal.addEventListener('abort', () => window.clearTimeout(overdue));
  const waking = () => cover.update({ waking: true, step: 'Waking Orbis', problem: undefined, failed: undefined });
  const wait = () => {
    window.clearTimeout(overdue);
    overdue = window.setTimeout(() => {
      asked = 0;
      cover.update({ waking: false, problem: slow });
    }, patience);
  };
  async function wake() {
    if (asked) return;
    const attempt = Date.now();
    asked = attempt;
    publishThemeSound('session.wake');
    waking();
    wait();
    try {
      await sentinelRequest('wake', {}, signal);
    } catch (error) {
      if (signal.aborted || asked !== attempt) return;
      asked = 0;
      window.clearTimeout(overdue);
      cover.update({
        waking: false,
        step: 'Orbis is suspended',
        problem: sentinelReason(error) ?? 'Orbis could not be reached. Try again.',
        failed: true,
      });
    }
  }
  const look = async () => {
    if (await orbisAnswers(signal)) {
      if (signal.aborted) return;
      stop.abort();
      rememberArrival({ reason: 'suspend' });
      leaveForGood();
      window.location.reload();
      return;
    }
    const status = await sentinelRequest<CoreUpdateStatus>('status', undefined, signal).catch(() => undefined);
    if (signal.aborted) return;
    if (status && !asked) {
      const { job, coreState, suspended } = status;
      const starting = ['running', 'restarting', 'created'].includes(coreState ?? '');
      if (coreJobIsActive(job) || (!suspended && coreState && !starting)) return leave();
      if (!suspended && starting) {
        asked = Date.now();
        waking();
        wait();
      }
    }
    window.setTimeout(look, every);
  };
  window.setTimeout(look, every);
}
