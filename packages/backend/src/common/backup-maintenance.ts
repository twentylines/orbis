import type { NextFunction, Request, Response } from 'express';
import { Injectable, Logger, ServiceUnavailableException, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { finalize } from 'rxjs';

type ResetStep = 'apps' | 'settings' | 'sessions' | 'accounts' | 'links' | 'finishing';
type MutationScope = { operation: string };

const logger = new Logger('Maintenance');
const active = new Set<MutationScope>();
const mutationScopes = new WeakMap<() => void, MutationScope>();
const drained = new Set<() => void>();
const available = new Set<() => void>();
const requests = new WeakMap<Request, { release: () => void; entered: boolean; disconnected: boolean }>();
let held = false;
let count = 0;
let acquiring = false;
let resetActive = false;
let resetStep: ResetStep | undefined;
let resetRecoveryRequired = false;
let settingsRestoreRecoveryRequired = false;

const notifyAvailable = () => {
  if (!backupMaintenanceActive()) for (const notify of available) notify();
};

export const resetRecoveryHeld = () => resetRecoveryRequired;
export const currentResetStep = () => resetStep;
export function setResetStep(step: ResetStep) {
  if (resetActive) resetStep = step;
}
export const resetOperationActive = () => resetActive;
export const setResetOperationActive = (value: boolean) => {
  resetActive = value;
  resetStep = undefined;
};
/** How often a reset, backup or restore had Orbis to itself since it started. */
export const backupMaintenanceCount = () => count;
export const backupMaintenanceLeaseHeld = () => held;
export const backupMaintenanceActive = () => held || acquiring || resetRecoveryRequired || settingsRestoreRecoveryRequired;
export const setSettingsRestoreRecoveryRequired = (required: boolean) => {
  settingsRestoreRecoveryRequired = required;
  notifyAvailable();
};
export const setResetRecoveryRequired = (required: boolean) => {
  resetRecoveryRequired = required;
  notifyAvailable();
};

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

// A queued continuation must finish before its already-admitted parent can drain.
export function borrowBackupMutation(parent: () => void, operation?: string): (() => void) | null {
  const scope = mutationScopes.get(parent);
  if (!scope || !active.has(scope) || held || settingsRestoreRecoveryRequired || resetRecoveryRequired) return null;
  return holdBackupMutation(operation ?? scope.operation);
}

export class BackupDrainBusyError extends Error {}

/** Waits for running changes to finish and keeps new ones out until it is released. */
export async function acquireBackupMaintenance(signal: AbortSignal = new AbortController().signal): Promise<() => void> {
  if (held || acquiring) throw new BackupDrainBusyError('Another system operation is in progress.');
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
          reject(new Error('The operation was cancelled.'));
        };
        const timeout = setTimeout(
          () => {
            cleanup();
            const operations = [...new Set(Array.from(active, (scope) => scope.operation))].sort().slice(0, 12);
            logger.warn(`Maintenance admission timed out. Active operations (${active.size}) include ${operations.join(', ')}.`);
            reject(new BackupDrainBusyError('Wait for current operations to finish, then try again.'));
          },
          Math.max(0, deadline - Date.now()),
        );
        drained.add(finished);
        signal.addEventListener('abort', cancelled, { once: true });
      });
    }
    signal.throwIfAborted();
    held = true;
    count++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      held = false;
      notifyAvailable();
    };
  } finally {
    acquiring = false;
    notifyAvailable();
  }
}

// The console shows read-only Host status while everything else waits.
export const recoverySessionRoute = (method: string, path: string) => method === 'GET' && /^\/api\/host-updates\/status\/?$/.test(path);

export function backupMaintenanceMiddleware(request: Request, response: Response, next: NextFunction) {
  const pathname = request.originalUrl.split('?')[0] ?? '';
  if (pathname.startsWith('/api/system-backups')) response.setHeader('Cache-Control', 'no-store');
  if (!pathname.startsWith('/api/') || /^\/api\/health\/?$/.test(pathname)) return next();
  if (recoverySessionRoute(request.method, pathname)) return next();
  if (/^\/api\/system-backups(?:\/|$)/.test(pathname)) return next();
  // Reset acquires the same gate itself. Counting its own request would make it wait for itself.
  if (request.method === 'POST' && /^\/api\/system-reset(?:\/(?:recover|passkey-options))?\/?$/.test(pathname)) return next();
  // Event streams stay open for the browser session.
  if (request.method === 'GET' && /^\/api\/(?:sse\/(?:app|app-logs|runtipi-logs)|assistant\/conversations\/[^/]+\/live)\/?$/.test(pathname))
    return next();
  if (
    (resetRecoveryRequired || settingsRestoreRecoveryRequired) &&
    !held &&
    (['GET', 'HEAD'].includes(request.method) || /^\/api\/auth\/(?:login|logout|verify-totp|passkeys\/login\/(?:options|verify))\/?$/.test(pathname))
  )
    return next();
  // The theme store may answer slowly. What changes because of it passes this gate on its own.
  const asksStore =
    (request.method === 'GET' && /^\/api\/themes\/catalogue(?:\/[a-z0-9-]+(?:\/pictures\/[a-f0-9]+)?)?\/?$/.test(pathname)) ||
    (request.method === 'POST' && /^\/api\/themes\/catalogue\/[a-z0-9-]+\/?$/.test(pathname));
  if (asksStore && !backupMaintenanceActive()) return next();
  // Widgets only read, and what they ask may answer slowly. A backup, an update or a restart never waits for them.
  if (request.method === 'GET' && /^\/api\/widgets\/(?:own\/[^/]+\/data|sources\/[^/]+)\/?$/.test(pathname) && !backupMaintenanceActive())
    return next();
  // An AI request makes its own requests, and each of those passes this gate.
  if (/^\/api\/(?:mcp|assistant\/tools|assistant\/conversations\/[^/]+\/actions\/[^/]+)\/?$/.test(pathname)) return next();
  // Monitor and access checks only read, and can outlive a browser request.
  if (
    !held &&
    (request.method === 'GET' || request.method === 'HEAD') &&
    /^\/api\/system\/(?:build|load|telemetry|host-telemetry|containers|host-processes|host-sensors|platform-access(?:\/apps)?)\/?$/.test(pathname)
  )
    return next();
  // They wait for the AI tools and their makers, and pass this gate themselves for the moment in which they save.
  if (
    !held &&
    /^(?:GET \/api\/assistant|PUT \/api\/assistant\/programs|POST \/api\/assistant\/(?:manage|login|finish))\/?$/.test(
      `${request.method} ${pathname}`,
    )
  )
    return next();
  const release = enterBackupMutation('HTTP authentication or guards');
  if (!release) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Retry-After', '2');
    return response
      .status(503)
      .json({ statusCode: 503, code: 'ORBIS_BACKUP_IN_PROGRESS', message: 'Orbis is finishing something. Try again shortly.' });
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
