import { useSyncExternalStore } from 'react';
import { validCoreUpdate, type CoreUpdateOperation } from './core-update-state';

type Preparation = { targetTag: string; operation?: CoreUpdateOperation };
type PendingPreparation = Preparation & { submitted: boolean };
type AcceptedUpdate = Preparation & { id: string };
type SubmittedUpdate = AcceptedUpdate & { operation: CoreUpdateOperation; expiresAt: number };
// Match the installed OTA rehearsal and allow Host's 120s admission window.
export const coreApplyTimeoutMs = 135_000;
const submittedUpdateKey = 'orbis-core-submitted-update-v1';
// Age out stale reload hints, never an open progress screen.
const submittedUpdateWaitMs = 30 * 60_000;
export const submissionHadItsChance = ({ expiresAt }: SubmittedUpdate) => expiresAt - submittedUpdateWaitMs + coreApplyTimeoutMs < Date.now();
let interrupted: (SubmittedUpdate & { rejected?: string; noBackup?: boolean }) | null = null;
const interruptedSnapshot = () => interrupted;
export function useInterruptedSubmission() {
  return useSyncExternalStore(subscribe, interruptedSnapshot, noPreparation);
}

export function updateRequestRejected(error: unknown) {
  const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
  return status >= 400 && status < 500 && status !== 408;
}

/** The update may go on, only its backup may not. */
const backupRefused = (error: unknown) => Boolean(error && typeof error === 'object' && 'status' in error && Number(error.status) === 422);

const preparations = new Map<symbol, PendingPreparation>();
const listeners = new Set<() => void>();
let pending: PendingPreparation | null = null;
let accepted: AcceptedUpdate | null = null;
let activeRequests = 0;
export const readCoreUpdatePreparation = () => pending;
const noPreparation = () => null;
const acceptedSnapshot = () => accepted;

function refreshPreparation() {
  pending = [...preparations.values()].at(-1) ?? null;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCoreUpdatePreparation() {
  return useSyncExternalStore(subscribe, readCoreUpdatePreparation, noPreparation);
}

export function useAcceptedCoreUpdate() {
  return useSyncExternalStore(subscribe, acceptedSnapshot, noPreparation);
}

export function readSubmittedCoreUpdate(now = Date.now()): SubmittedUpdate | null {
  try {
    const raw = sessionStorage.getItem(submittedUpdateKey);
    if (!raw || raw.length > 512) return null;
    const value = JSON.parse(raw);
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).length !== 4 ||
      typeof value.id !== 'string' ||
      typeof value.targetTag !== 'string' ||
      !validCoreUpdate(value.id, value.targetTag) ||
      !['update', 'downgrade'].includes(value.operation) ||
      !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= now ||
      value.expiresAt - now > submittedUpdateWaitMs
    )
      return null;
    return value;
  } catch {
    return null;
  }
}

function rememberSubmittedCoreUpdate(planId: string, preparation: Preparation) {
  if (!validCoreUpdate(planId, preparation.targetTag)) return;
  const submission: SubmittedUpdate = {
    id: planId,
    targetTag: preparation.targetTag,
    operation: preparation.operation ?? 'update',
    expiresAt: Date.now() + submittedUpdateWaitMs,
  };
  try {
    sessionStorage.setItem(submittedUpdateKey, JSON.stringify(submission));
  } catch {
    // Keep the in-memory receipt even when storage is blocked.
  }
  return submission;
}

function clearSavedSubmission(id: string) {
  if (readSubmittedCoreUpdate()?.id !== id) return;
  try {
    sessionStorage.removeItem(submittedUpdateKey);
  } catch {
    // The saved request also expires.
  }
}

export function forgetSubmittedCoreUpdate(id: string) {
  clearSavedSubmission(id);
  if (interrupted?.id !== id) return;
  interrupted = null;
  refreshPreparation();
}

export function publishAcceptedCoreUpdate(update: AcceptedUpdate) {
  accepted = update;
  forgetSubmittedCoreUpdate(update.id);
  for (const listener of listeners) listener();
}

export function forgetAcceptedCoreUpdate(id: string) {
  if (accepted?.id !== id) return;
  accepted = null;
  for (const listener of listeners) listener();
}

// This protects the current page from chunk-recovery reloads. It never grants
// update authority or retries an operation whose acknowledgement was lost.
export const coreUpdateRequestPending = () => activeRequests > 0 || interrupted !== null;

export async function duringCoreUpdateRequest<T>(
  request: (submitted: (planId?: string) => void) => Promise<T>,
  preparation?: Preparation,
): Promise<T> {
  const token = Symbol();
  let submission: SubmittedUpdate | undefined;
  activeRequests += 1;
  if (preparation) {
    preparations.set(token, { ...preparation, submitted: false });
    refreshPreparation();
  }
  try {
    return await request((planId) => {
      if (preparation && preparations.has(token)) {
        if (planId) submission = rememberSubmittedCoreUpdate(planId, preparation);
        preparations.set(token, { ...preparation, submitted: true });
        refreshPreparation();
      }
    });
  } catch (error) {
    // Publish the receipt in the same notification that ends preparation, so
    // a lost acknowledgement cannot briefly reveal the dashboard.
    if (submission && accepted?.id !== submission.id) {
      const rejected = updateRequestRejected(error);
      if (rejected) clearSavedSubmission(submission.id);
      const reason = error instanceof Error && error.message.trim();
      interrupted = { ...submission, ...(rejected ? { rejected: reason || 'Check Updates and try again.', noBackup: backupRefused(error) } : {}) };
    }
    throw error;
  } finally {
    activeRequests -= 1;
    if (preparations.delete(token)) refreshPreparation();
  }
}
