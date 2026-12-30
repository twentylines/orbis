import type { Request } from 'express';
import { lt, valid } from 'semver';
import { readHostSocket } from '@/modules/system/host-socket';
import { isRecord } from './values';

const stages = {
  'backing-up': 'preparing',
  preparing: 'preparing',
  downloading: 'downloading',
  stopping: 'applying',
  snapshotting: 'applying',
  installing: 'applying',
  starting: 'starting',
  verifying: 'verifying',
  recovering: 'recovering',
} as const;
type Update = { operation: 'update' | 'downgrade'; stage: (typeof stages)[keyof typeof stages] };

const interval = 500;
/** Nothing that goes wrong on the server may keep Orbis closed for good. */
const longest = 8 * 60_000;
const silence = 20_000;

const parseUpdate = (value: unknown): Update | null => {
  const job = isRecord(value) ? value.job : null;
  if (!isRecord(job) || (job.state !== 'running' && job.state !== 'recovering')) return null;
  const from = valid(typeof job.from === 'string' ? job.from : process.env.ORBIS_VERSION);
  const to = valid(typeof job.targetTag === 'string' ? job.targetTag : null);
  return { operation: from && to && lt(to, from) ? 'downgrade' : 'update', stage: stages[job.phase as keyof typeof stages] ?? 'verifying' };
};
const readUpdate = () =>
  readHostSocket(process.env.ORBIS_HOST_SOCKET, '/v1/status', parseUpdate, (reason) => {
    if (reason === 'missing') return null;
    throw new Error('The host service cannot say whether an update is running');
  });
const pause = (time: number) => new Promise<void>((resolve) => setTimeout(resolve, time).unref());

let update: Update | null = null;
let following = false;
export const currentUpdate = () => update;

/** What is done here now would be lost if this version turns out not to work and the previous one comes back. */
export const updateHoldsOrbis = () => Boolean(update && update.stage !== 'preparing' && update.stage !== 'downloading');

/** Protected apps keep asking who may use them, and open dashboards ask how the update goes. */
export const openDuringUpdate = (request: Request, pathname: string) =>
  /^\/api\/auth\/traefik\/?$/.test(pathname) ||
  (['GET', 'HEAD'].includes(request.method) &&
    /^\/api\/(?:health|user-context|host-updates\/(?:status|versions)|system\/(?:build|sentinel))\/?$/.test(pathname));

/** Resolves once Host has answered or was asked often enough, and goes on until no update is running. */
export async function followUpdate(over: () => void, read = readUpdate) {
  if (following) return;
  following = true;
  let answered = Date.now();
  let known = false;
  let closed: number | undefined;
  const ask = async () => {
    try {
      update = await read();
      known = true;
      answered = Date.now();
    } catch {
      if (Date.now() - answered > silence) {
        update = null;
        known = true;
      }
    }
    if (updateHoldsOrbis()) closed ??= Date.now();
    if (closed && Date.now() - closed > longest) update = null;
  };
  for (let attempt = 0; attempt < 3 && !known; attempt += 1) {
    if (attempt) await pause(300);
    await ask();
  }
  const watch = async () => {
    while (update || !known) {
      await pause(interval);
      await ask();
    }
    following = false;
  };
  if (update || !known) void watch().then(over);
  else following = false;
}
