import { setTimeout as pause } from 'node:timers/promises';
import type Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import { appContainers } from './app-containers';

const STEADY = 10_000;
const LONGEST = 150_000;

/**
 * Many apps give up a few times until their database is there, so a restart alone means nothing. Docker waits twice as
 * long before each one: seven of them take 13 seconds, ten take 100.
 */
async function restarts(docker: Dockerode, appUrn: AppUrn) {
  const { own } = await appContainers(docker, appUrn, AbortSignal.timeout(10_000));
  const states = await Promise.all(own.map(({ Id }) => docker.getContainer(Id).inspect({ abortSignal: AbortSignal.timeout(10_000) })));
  const looping = states.filter(({ RestartCount, State }) => {
    if (!RestartCount) return false;
    if (State.Restarting) return true;
    return State.Running ? Date.now() - Date.parse(State.StartedAt) < STEADY : State.ExitCode !== 0;
  });
  const enough = own.length > 1 ? 10 : 7;
  return {
    looping: looping.length > 0,
    hopeless: looping.some(({ RestartCount, State }) => RestartCount >= enough && (State.Restarting || !State.Running)),
  };
}

/** Whether a container of this app stops again after every start. Its program never ran, so there is nothing of value yet. */
export const neverRuns = async (docker: Dockerode, appUrn: AppUrn) => (await restarts(docker, appUrn)).hopeless;

/** Waits until the containers keep running, or it is clear that they never will. Says whether they do. */
export async function keepsRunning(docker: Dockerode, appUrn: AppUrn, every = 2000) {
  for (const end = Date.now() + LONGEST; Date.now() < end; await pause(every)) {
    const now = await restarts(docker, appUrn);
    if (now.hopeless) return false;
    if (!now.looping) break;
  }
  return true;
}
