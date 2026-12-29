import files from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { Subject } from 'rxjs';
import { ResetState } from '@/modules/system-reset/reset-state';
import { DATA_DIR } from './constants';
import { currentUpdate, openDuringUpdate, updateHoldsOrbis } from './update-gate';
import { currentResetStep, recoverySessionRoute, resetOperationActive, resetRecoveryHeld, waitForBackupMutation } from './backup-maintenance';

const clientStatusChanges = new Subject<undefined | 'host-shutdown' | 'orbis-shutdown'>();
/** Whoever stops Orbis leaves the reason here first. An update or restart leaves none. */
export function stopReason(directory = DATA_DIR): unknown {
  try {
    const { action, at } = JSON.parse(files.readFileSync(path.join(directory, 'state', 'power.json'), 'utf8'));
    return typeof at === 'number' && Math.abs(Date.now() / 1000 - at) <= 300 ? action : undefined;
  } catch {
    return undefined;
  }
}
/** Open dashboards learn the reason before their streams end. Without one they simply reconnect. */
export function notifyShutdown(directory = DATA_DIR) {
  const action = stopReason(directory);
  if (action === 'shutdown') clientStatusChanges.next('host-shutdown');
  else if (action === 'stop-orbis') clientStatusChanges.next('orbis-shutdown');
}
let clientStatusPending = false;
export const observeClientStatusChanges = () => clientStatusChanges.asObservable();
export const notifyResetStarted = () => {
  if (resetOperationActive()) clientStatusChanges.next(undefined);
};
export const notifyClientStatusChanged = () => {
  if (clientStatusPending) return;
  clientStatusPending = true;
  void waitForBackupMutation().then((release) => {
    clientStatusPending = false;
    release();
    clientStatusChanges.next(undefined);
  });
};

export type OperationStatus =
  | { state: 'idle' }
  | { state: 'resetting'; stage: 'preparing' | 'resetting' | 'recovering' }
  | ({ state: 'updating' | 'downgrading' } & NonNullable<ReturnType<typeof currentUpdate>>);

export async function readOperationStatus(readReset = () => new ResetState(DATA_DIR).read()): Promise<OperationStatus> {
  if (resetRecoveryHeld()) return { state: 'resetting', stage: 'recovering' };
  if (!resetOperationActive()) {
    const update = currentUpdate();
    return update ? { state: update.operation === 'update' ? 'updating' : 'downgrading', ...update } : { state: 'idle' };
  }
  const reset = await readReset().catch(() => null);
  return { state: 'resetting', stage: reset?.phase === 'prepared' ? 'preparing' : 'resetting' };
}

export async function readClientOperationStatus(readReset = () => new ResetState(DATA_DIR).read()) {
  const reset = await readReset().catch(() => null);
  return {
    version: 1 as const,
    status: await readOperationStatus(async () => reset),
    resetGeneration: reset?.phase === 'complete' ? reset.id : null,
  };
}

export async function restorationMiddleware(request: Request, response: Response, next: NextFunction) {
  const pathname = request.originalUrl.split('?')[0] ?? '';
  if (/^\/api\/system\/(?:restoration-status|operation-status)\/?$/.test(pathname) && ['GET', 'HEAD'].includes(request.method)) {
    response.setHeader('Cache-Control', 'no-store');
    if (request.query?.client !== '1') return response.json(await readOperationStatus());
    const snapshot = await readClientOperationStatus();
    // Keep the status envelope compatible with already-open clients.
    const step = currentResetStep();
    if (step && snapshot.status.state === 'resetting' && snapshot.status.stage !== 'recovering') response.setHeader('X-Orbis-Reset-Step', step);
    return response.json(snapshot);
  }
  if (!resetOperationActive() && !resetRecoveryHeld()) {
    if (!updateHoldsOrbis() || !pathname.startsWith('/api/') || openDuringUpdate(request, pathname)) return next();
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Retry-After', '2');
    return response.status(503).json({ statusCode: 503, code: 'ORBIS_UPDATE_IN_PROGRESS', message: 'Orbis is being updated.' });
  }
  if (!pathname.startsWith('/api/') || recoverySessionRoute(request.method, pathname)) return next();
  const open =
    request.method === 'GET'
      ? /^\/api\/(?:health|auth\/passkeys\/availability|system-backups\/restores|host-updates\/versions|system\/(?:build|sentinel)|user-context)\/?$/
      : /^\/api\/(?:auth\/(?:login|logout|verify-totp|passkeys\/login\/(?:options|verify))|system-reset\/(?:recover|passkey-options))\/?$/;
  if (open.test(pathname)) return next();
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Retry-After', '2');
  return response.status(503).json({ statusCode: 503, code: 'ORBIS_RESTORATION_IN_PROGRESS', message: 'Orbis is being reset.' });
}
