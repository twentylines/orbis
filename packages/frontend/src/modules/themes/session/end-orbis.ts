import { sendJson } from '@/lib/dashboard-json';
import { leaveForGood } from '@/lib/departure';
import { orbisAnswers } from '@/lib/orbis-answers';
import { announceShutdown } from '@/lib/shutdown';
import { observeSuspension } from '@/lib/suspension';
import { coverSession, endSessionCover, rememberArrival } from './session-cover';

/** Ending the server belongs to Sentinel, which still answers while Orbis is away. It opens with the question already asked. */
export const inSentinel: Partial<Record<string, string>> = {
  'open-sentinel': '',
  'suspend-orbis': '#suspend',
  'restart-server': '#restart',
  'turn-off-server': '#shutdown',
  'restart-orbis': '#restart-orbis',
  'turn-off-orbis': '#stop-orbis',
};
const requests = { 'suspend-orbis': 'suspend', 'restart-orbis': 'restart', 'turn-off-orbis': 'shutdown' } as const;
export type OrbisEnding = keyof typeof requests;
export const endsOrbis = (action: string): action is OrbisEnding => Object.hasOwn(requests, action);

const pause = (time: number) => new Promise((done) => window.setTimeout(done, time));

async function whenSuspended() {
  for (const end = Date.now() + 60_000; Date.now() < end; await pause(700)) {
    const answer = await fetch('/api/health', { method: 'HEAD', cache: 'no-store', credentials: 'omit' }).catch(() => null);
    if (!answer) continue;
    observeSuspension(answer);
    if (answer.headers.get('X-Orbis-Suspended') === '1') return true;
  }
  return false;
}

async function whenBack() {
  let gone = false;
  for (const end = Date.now() + 120_000; Date.now() < end; await pause(700)) {
    const answers = await orbisAnswers(AbortSignal.timeout(3500));
    if (gone && answers) return true;
    gone ||= !answers;
  }
  return false;
}

/** The signed-in owner ends Orbis itself, and the apps keep running. Whatever goes wrong is up to Sentinel, which says why. */
export async function endOrbis(action: OrbisEnding, sentinel: () => void) {
  try {
    const answer = await sendJson('/api/host-updates/orbis/power', { body: { action: requests[action] }, timeout: 15_000 });
    if (!answer.ok) return sentinel();
  } catch {
    return sentinel();
  }
  if (action === 'turn-off-orbis') return announceShutdown('stop-orbis');
  if (action === 'suspend-orbis') return (await whenSuspended()) ? undefined : sentinel();
  coverSession({ template: 'shutdown', reason: 'restart', target: 'orbis', step: 'Restarting Orbis' });
  if (!(await whenBack())) {
    endSessionCover();
    return sentinel();
  }
  rememberArrival({ reason: 'restart' });
  leaveForGood();
  window.location.reload();
}
