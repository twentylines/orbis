import type { NextFunction, Request, Response } from 'express';
import { Injectable, Logger, ServiceUnavailableException, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { finalize } from 'rxjs';
import {
  useVerifiedCoreCompletion,
  type VerifiedCoreCompletion,
  type CoreCaptureCompletionDetails,
} from '../modules/host-updates/host-core-capture-completion-client';
import { canonicalPublicationJson } from '../modules/host-updates/host-controller-publication';
import {
  useVerifiedCoreAbortComplete,
  type VerifiedCoreAbortComplete,
  type CoreCaptureAbortDetails,
} from '../modules/host-updates/host-core-capture-abort-client';
import {
  useVerifiedCoreEmptyAbortComplete,
  type VerifiedCoreEmptyAbortComplete,
  type CoreCaptureEmptyAbortDetails,
} from '../modules/host-updates/host-core-capture-empty-abort-client';

let held = false;
let shuttingDown = false;

// Stop admitting mutations without waiting for, or releasing, another owner's lease.
export function holdShutdown() {
  if (shuttingDown) throw new ServiceUnavailableException('Shutdown already requested.');
  shuttingDown = true;
  return () => {
    shuttingDown = false;
    if (!backupMaintenanceActive()) for (const notify of available) notify();
  };
}
let acquiring = false;
// Production queue consumers must remain closed until backup journals have been checked.
let recoveryRequired = process.env.NODE_ENV === 'production';
let restoreRecoveryRequired = false;
let resetRecoveryRequired = process.env.NODE_ENV === 'production';
export const resetRecoveryHeld = () => resetRecoveryRequired;
let resetActive = false;
type ResetStep = 'apps' | 'settings' | 'sessions' | 'accounts' | 'links' | 'finishing';
let resetStep: ResetStep | undefined;
export const currentResetStep = () => resetStep;
export function setResetStep(step: ResetStep) {
  if (resetActive) resetStep = step;
}
export const resetOperationActive = () => resetActive;
export const setResetOperationActive = (active: boolean) => {
  resetActive = active;
  resetStep = undefined;
};
let settingsRestoreRecoveryRequired = false;
let corePreparationRecoveryRequired = false;
export const backupRecoveryOutsideResetActive = () =>
  recoveryRequired ||
  restoreRecoveryRequired ||
  settingsRestoreRecoveryRequired ||
  corePreparationRecoveryRequired ||
  captureRecoveryRequired ||
  captureInitializing;
export const corePreparationRecoveryHeld = () => corePreparationRecoveryRequired;
export const setCorePreparationRecoveryRequired = (required: boolean) => {
  corePreparationRecoveryRequired = required;
  if (!backupMaintenanceActive()) for (const notify of available) notify();
};
let captureRecoveryRequired = false;
let captureInitializing = false;
let initializedCaptureApproval: CoreCaptureCompletionDetails | undefined;
export const coreCaptureRecoveryRequired = () => captureRecoveryRequired;
export const backupMaintenanceLeaseHeld = () => held;
export const holdCoreCaptureRecovery = () => {
  captureRecoveryRequired = true;
};
const logger = new Logger('BackupMaintenance');
type MutationScope = { operation: string };
const active = new Set<MutationScope>();
const mutationScopes = new WeakMap<() => void, MutationScope>();
const drained = new Set<() => void>();
const available = new Set<() => void>();
const requests = new WeakMap<Request, { release: () => void; entered: boolean; disconnected: boolean }>();

export const backupMaintenanceActive = () =>
  shuttingDown ||
  held ||
  acquiring ||
  recoveryRequired ||
  restoreRecoveryRequired ||
  resetRecoveryRequired ||
  settingsRestoreRecoveryRequired ||
  corePreparationRecoveryRequired ||
  captureRecoveryRequired ||
  captureInitializing;
export const backupMaintenanceOutsideResetActive = () =>
  shuttingDown ||
  held ||
  acquiring ||
  recoveryRequired ||
  restoreRecoveryRequired ||
  settingsRestoreRecoveryRequired ||
  corePreparationRecoveryRequired ||
  captureRecoveryRequired ||
  captureInitializing;
export const setSettingsRestoreRecoveryRequired = (required: boolean) => {
  settingsRestoreRecoveryRequired = required;
  if (!backupMaintenanceActive()) for (const notify of available) notify();
};
export const setResetRecoveryRequired = (required: boolean) => {
  resetRecoveryRequired = required;
  if (!backupMaintenanceActive()) for (const notify of available) notify();
};
export const setBackupRecoveryRequired = (required: boolean) => {
  recoveryRequired = required;
  if (!backupMaintenanceActive()) for (const notify of available) notify();
};

export const setRestoreRecoveryRequired = (required: boolean) => {
  restoreRecoveryRequired = required;
  if (!backupMaintenanceActive()) for (const notify of available) notify();
};

const captureApprovalIdentity = (details: CoreCaptureCompletionDetails) =>
  canonicalPublicationJson({
    id: details.id,
    sourceSha256: details.sourceSha256,
    sourceHoldSha256: details.sourceHoldSha256,
    completionSha256: details.completionSha256,
    pointReservationSha256: details.pointReservationSha256,
    controller: details.controller,
  });

export async function initializeCoreCaptureRecovery<T>(
  token: VerifiedCoreCompletion,
  work: (details: CoreCaptureCompletionDetails) => Promise<T>,
): Promise<T> {
  try {
    return await useVerifiedCoreCompletion(token, async (details) => {
      if (!captureRecoveryRequired || !held || active.size !== 0 || captureInitializing || corePreparationRecoveryRequired)
        throw new Error('Core capture initialization is not available.');
      captureInitializing = true;
      captureRecoveryRequired = false;
      initializedCaptureApproval = details;
      return work(details);
    });
  } catch (error) {
    // An authenticated callback may have started mutating even when the socket post-check failed.
    if (captureInitializing) captureRecoveryRequired = true;
    throw error;
  }
}

export async function settleCoreCaptureRecovery(token: VerifiedCoreCompletion, continuationSha256?: string, signal?: AbortSignal): Promise<void> {
  const verify = (details: CoreCaptureCompletionDetails) => {
    signal?.throwIfAborted();
    if (
      details.state !== 'complete' ||
      (continuationSha256 !== undefined && details.continuationSha256 !== continuationSha256) ||
      !initializedCaptureApproval ||
      captureApprovalIdentity(details) !== captureApprovalIdentity(initializedCaptureApproval) ||
      !held ||
      !captureInitializing ||
      captureRecoveryRequired ||
      active.size !== 0 ||
      recoveryRequired ||
      restoreRecoveryRequired ||
      resetRecoveryRequired ||
      settingsRestoreRecoveryRequired ||
      corePreparationRecoveryRequired
    )
      throw new Error('Core capture continuation is not available.');
  };
  let completed: CoreCaptureCompletionDetails | undefined;
  await useVerifiedCoreCompletion(token, async (details) => {
    verify(details);
    completed = details;
  });
  if (!completed) throw new Error('Core capture continuation is not available.');
  verify(completed);
  // Clear only after the authenticated callback and its socket post-check both succeeded.
  captureInitializing = false;
  initializedCaptureApproval = undefined;
}

export async function settleCoreCaptureAbortRecovery(
  token: VerifiedCoreAbortComplete,
  verifySource: (details: CoreCaptureAbortDetails) => Promise<void>,
): Promise<void> {
  const check = () => {
    if (
      !held ||
      active.size !== 0 ||
      !captureRecoveryRequired ||
      captureInitializing ||
      initializedCaptureApproval ||
      recoveryRequired ||
      restoreRecoveryRequired ||
      resetRecoveryRequired ||
      settingsRestoreRecoveryRequired ||
      corePreparationRecoveryRequired
    )
      throw new Error('Core capture cancellation is not ready to settle.');
  };
  check();
  await useVerifiedCoreAbortComplete(token, async (details) => {
    check();
    if (details.state !== 'complete' || !details.continuationSha256) throw new Error('Core capture cancellation is not committed.');
    await verifySource(details);
    check();
  });
  check();
  // The source still owns the mutation lease until its caller releases it synchronously.
  captureRecoveryRequired = false;
}

export async function settleCoreCaptureEmptyAbortRecovery(
  token: VerifiedCoreEmptyAbortComplete,
  verifySource: (details: CoreCaptureEmptyAbortDetails) => Promise<void>,
) {
  const check = () => {
    if (
      !held ||
      active.size !== 0 ||
      !captureRecoveryRequired ||
      captureInitializing ||
      initializedCaptureApproval ||
      recoveryRequired ||
      restoreRecoveryRequired ||
      resetRecoveryRequired ||
      settingsRestoreRecoveryRequired ||
      corePreparationRecoveryRequired
    )
      throw new Error('Early capture cancellation is not ready to settle.');
  };
  check();
  await useVerifiedCoreEmptyAbortComplete(token, async (details) => {
    check();
    if (details.version !== 2 || details.state !== 'complete' || details.sourceMarker !== 'absent' || !details.continuationSha256)
      throw new Error('Early capture cancellation is not committed.');
    await verifySource(details);
    check();
  });
  check();
  captureRecoveryRequired = false;
}

export async function waitForBackupMutation(operation?: string) {
  let release = enterBackupMutation(operation);
  while (!release) {
    await new Promise<void>((resolve) => {
      const notify = () => {
        available.delete(notify);
        resolve();
      };
      available.add(notify);
    });
    release = enterBackupMutation(operation);
  }
  return release;
}

function holdBackupMutation(operation: string): () => void {
  const scope = { operation };
  active.add(scope);
  const release = () => {
    if (!active.delete(scope)) return;
    if (!active.size) for (const notify of drained) notify();
  };
  mutationScopes.set(release, scope);
  return release;
}

export function enterBackupMutation(operation = 'background operation'): (() => void) | null {
  return backupMaintenanceActive() ? null : holdBackupMutation(operation);
}

// A reauthorized reset can reconcile its own backup custody before draining the general mutation queue.
export function enterResetOwnershipReconciliation(): (() => void) | null {
  return backupMaintenanceOutsideResetActive() || resetOperationActive() ? null : holdBackupMutation('Reset ownership reconciliation');
}

// A queued continuation must finish before its already-admitted parent can drain.
export function borrowBackupMutation(parent: () => void, operation?: string): (() => void) | null {
  const scope = mutationScopes.get(parent);
  if (!scope || !active.has(scope) || held || backupRecoveryOutsideResetActive() || resetRecoveryHeld()) return null;
  return holdBackupMutation(operation ?? scope.operation);
}

export class BackupDrainBusyError extends Error {}

export async function acquireBackupMaintenance(signal: AbortSignal): Promise<() => void> {
  if (shuttingDown || held || acquiring) throw new BackupDrainBusyError('Another full backup is in progress.');
  acquiring = true;
  const deadline = Date.now() + 30_000;
  try {
    signal.throwIfAborted();
    while (active.size) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timeout);
          signal.removeEventListener('abort', cancelled);
          drained.delete(finished);
        };
        const finished = () => {
          cleanup();
          resolve();
        };
        const cancelled = () => {
          cleanup();
          reject(new Error('Backup cancelled.'));
        };
        const timeout = setTimeout(
          () => {
            cleanup();
            const operations = [...new Set(Array.from(active, (scope) => scope.operation))].sort().slice(0, 12);
            logger.warn(`Maintenance admission timed out. Active operations (${active.size}) include ${operations.join(', ')}.`);
            reject(new BackupDrainBusyError('Wait for current operations to finish, then retry the backup.'));
          },
          Math.max(0, deadline - Date.now()),
        );
        drained.add(finished);
        signal.addEventListener('abort', cancelled, { once: true });
      });
    }
    signal.throwIfAborted();
    held = true;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        held = false;
        if (!backupMaintenanceActive()) for (const notify of available) notify();
      }
    };
  } finally {
    acquiring = false;
    if (!backupMaintenanceActive()) for (const notify of available) notify();
  }
}

// The console needs read-only Host status before it can display its unlock form.
// Control validates the operator and applies its own per-action maintenance checks.
export function recoverySessionRoute(method: string, path: string) {
  return (
    (method === 'GET' && /^\/api\/(?:host-updates\/status|system-reset\/unlock)\/?$/.test(path)) ||
    (method === 'POST' && /^\/api\/system-reset\/(?:unlock|session|lock|control)\/?$/.test(path))
  );
}

export function backupMaintenanceMiddleware(request: Request, response: Response, next: NextFunction) {
  const pathname = request.originalUrl.split('?')[0] ?? '';
  if (pathname.startsWith('/api/system-backups')) response.setHeader('Cache-Control', 'no-store');
  if (!pathname.startsWith('/api/') || /^\/api\/health\/?$/.test(pathname)) return next();
  if (recoverySessionRoute(request.method, pathname)) return next();
  // Host checks the exact interrupted job. Stale recovery flags must not mask it.
  if (!held && !acquiring && !shuttingDown && !resetActive && request.method === 'POST' && /^\/api\/host-updates\/recover\/?$/.test(pathname))
    return next();
  if (captureRecoveryRequired || captureInitializing) {
    if (request.method === 'POST' && /^\/api\/auth\/(?:login|logout|verify-totp|passkeys\/login\/(?:options|verify))\/?$/.test(pathname))
      return next();
    if (request.method === 'GET' && /^\/api\/auth\/passkeys\/availability\/?$/.test(pathname)) return next();
    const recovery =
      /^\/api\/system-backups\/time-machine\/recovery\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(\/continue)?\/?$/.exec(
        pathname,
      );
    if (recovery && ((request.method === 'GET' && !recovery[1]) || (request.method === 'POST' && !!recovery[1] && !captureInitializing)))
      return next();
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Retry-After', '2');
    return response.status(503).json({ statusCode: 503, code: 'ORBIS_CAPTURE_RECOVERY_REQUIRED', message: 'Capture recovery requires review.' });
  }
  if (/^\/api\/system-backups(?:\/|$)/.test(pathname)) return next();
  // Reset acquires and retains the same drain itself; counting its admission request would deadlock it.
  if (request.method === 'POST' && /^\/api\/system-reset(?:\/(?:recover|passkey-options))?\/?$/.test(pathname)) return next();
  // A held restore must still admit fresh operator authentication for protected recovery.
  if (
    (restoreRecoveryRequired || settingsRestoreRecoveryRequired) &&
    request.method === 'POST' &&
    /^\/api\/auth\/(?:login|verify-totp|passkeys\/login\/(?:options|verify))\/?$/.test(pathname)
  )
    return next();
  // Event streams stay open for the browser session and do not mutate snapshot data.
  if (request.method === 'GET' && /^\/api\/sse\/(?:app|app-logs|runtipi-logs)\/?$/.test(pathname)) return next();
  if (
    (recoveryRequired || restoreRecoveryRequired || resetRecoveryRequired || settingsRestoreRecoveryRequired || corePreparationRecoveryRequired) &&
    !held &&
    (['GET', 'HEAD'].includes(request.method) || /^\/api\/auth\/(?:login|logout|verify-totp|passkeys\/login\/(?:options|verify))\/?$/.test(pathname))
  )
    return next();
  // Monitor and access checks read the host and may outlive a browser request.
  // Their in-memory results do not participate in a snapshot. Block new reads
  // once maintenance owns the lease, just as for other protected endpoints.
  if (
    !held &&
    (request.method === 'GET' || request.method === 'HEAD') &&
    /^\/api\/system\/(?:build|load|telemetry|host-telemetry|containers|host-processes|host-sensors|platform-access(?:\/apps)?)\/?$/.test(pathname)
  )
    return next();
  const release = enterBackupMutation('HTTP authentication or guards');
  if (!release) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Retry-After', '2');
    return response
      .status(503)
      .json({ statusCode: 503, code: 'ORBIS_BACKUP_IN_PROGRESS', message: 'A full backup is taking a consistent snapshot. Try again shortly.' });
  }
  const state = { release, entered: false, disconnected: false };
  requests.set(request, state);
  const beforeController = () => {
    if (!state.entered) release();
  };
  response.once('finish', beforeController);
  response.once('close', () => {
    state.disconnected = true;
    beforeController();
  });
  next();
}

@Injectable()
export class BackupMaintenanceInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest<Request>();
    const state = requests.get(request);
    if (!state) return next.handle();
    if (state.disconnected) throw new ServiceUnavailableException('The request disconnected before it could be processed.');
    state.entered = true;
    const scope = mutationScopes.get(state.release);
    // Use the registered route template, never the request URL or its parameters.
    const route = request.route?.path;
    if (scope && typeof route === 'string') scope.operation = `${request.method} ${route}`;
    try {
      return next.handle().pipe(finalize(state.release));
    } catch (error) {
      state.release();
      throw error;
    }
  }
}
