import { setTimeout as pause } from 'node:timers/promises';
import Dockerode from 'dockerode';
import type { AppUrn } from '@runtipi/common/types';
import { appContainers } from './app-containers';
import { awaitedHelpers, hasFinished } from './finished-containers';

const STEADY = 10_000;
const LONGEST = 150_000;
const SLOWEST = 600_000;
const UNHEALTHY = 180_000;

async function inspectAll(docker: Dockerode, appUrn: AppUrn) {
  const { own } = await appContainers(docker, appUrn, AbortSignal.timeout(10_000));
  return Promise.all(own.map(({ Id }) => docker.getContainer(Id).inspect({ abortSignal: AbortSignal.timeout(10_000) })));
}

/**
 * Many apps give up a few times until their database is there, so a restart alone means nothing. Docker waits twice as
 * long before each one: seven of them take 13 seconds, ten take 100.
 */
function restarts(states: Pick<Dockerode.ContainerInspectInfo, 'RestartCount' | 'State'>[]) {
  const looping = states.filter(({ RestartCount, State }) => {
    if (!RestartCount) return false;
    if (State.Restarting) return true;
    return State.Running ? Date.now() - Date.parse(State.StartedAt) < STEADY : State.ExitCode !== 0;
  });
  const enough = states.length > 1 ? 10 : 7;
  return {
    looping: looping.length > 0,
    hopeless: looping.some(({ RestartCount, State }) => RestartCount >= enough && (State.Restarting || !State.Running)),
  };
}

/** Whether a container of this app stops again after every start. Its program never ran, so there is nothing of value yet. */
export const neverRuns = async (docker: Dockerode, appUrn: AppUrn) => restarts(await inspectAll(docker, appUrn)).hopeless;

/** Waits until the containers keep running, or it is clear that they never will. Says whether they do. */
export async function keepsRunning(docker: Dockerode, appUrn: AppUrn, every = 2000) {
  for (const end = Date.now() + LONGEST; Date.now() < end; await pause(every)) {
    const now = restarts(await inspectAll(docker, appUrn));
    if (now.hopeless) return false;
    if (!now.looping) break;
  }
  return true;
}

/**
 * Compose gives up on a start as soon as one container ends, also when Docker starts it again a second later because its
 * database was not there yet. This gives a slow first start its time. `partly` means that Compose never started the rest.
 */
export async function settles(appUrn: AppUrn, docker = new Dockerode(), { every = 2000, limit = SLOWEST, patience = UNHEALTHY } = {}) {
  let unhealthy: number | undefined;
  for (const end = Date.now() + limit; Date.now() < end; await pause(every)) {
    const all = await inspectAll(docker, appUrn);
    const awaited = awaitedHelpers(all.map(({ Config }) => Config.Labels));
    const waiting = all.filter(({ State }) => State.Status === 'created');
    const begun = all.filter((item) => !waiting.includes(item) && !hasFinished(item, awaited));
    const { looping, hopeless } = restarts(begun);
    if (!begun.length || hopeless || begun.some(({ State }) => State.Paused || (!State.Running && !State.Restarting))) return false;
    const health = begun.map(({ State }) => State.Health?.Status);
    unhealthy = health.includes('unhealthy') ? (unhealthy ?? Date.now()) : undefined;
    if (unhealthy !== undefined && Date.now() - unhealthy >= patience) return false;
    if (looping || begun.some(({ State }) => State.Restarting) || health.some((one) => one === 'starting' || one === 'unhealthy')) continue;
    return waiting.length ? 'partly' : 'running';
  }
  return false;
}
