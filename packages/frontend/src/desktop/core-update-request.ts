import { useSyncExternalStore } from 'react';
import { validCoreUpdate, type CoreUpdateOperation } from './core-update-state';

type Preparation = { targetTag: string; operation?: CoreUpdateOperation };
type PendingPreparation = Preparation & { submitted: boolean };
type AcceptedUpdate = Preparation & { id: string };
type SubmittedUpdate = AcceptedUpdate & { operation: CoreUpdateOperation; expiresAt: number };
const submittedUpdateKey = 'orbis-core-submitted-update-v1';
const submittedUpdateWaitMs = 45_000;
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
  try {
    sessionStorage.setItem(
      submittedUpdateKey,
      JSON.stringify({
        id: planId,
        targetTag: preparation.targetTag,
        operation: preparation.operation ?? 'update',
        expiresAt: Date.now() + submittedUpdateWaitMs,
      }),
    );
  } catch {
    /* Storage only helps the same tab show the request on reload. */
  }
}

export function forgetSubmittedCoreUpdate(id: string) {
  if (readSubmittedCoreUpdate()?.id !== id) return;
  try {
    sessionStorage.removeItem(submittedUpdateKey);
  } catch {
    /* The saved request also has a short expiry. */
  }
}

export function publishAcceptedCoreUpdate(update: AcceptedUpdate) {
  forgetSubmittedCoreUpdate(update.id);
  accepted = update;
  for (const listener of listeners) listener();
}

export function forgetAcceptedCoreUpdate(id: string) {
  if (accepted?.id !== id) return;
  accepted = null;
  for (const listener of listeners) listener();
}

// This protects the current page from chunk-recovery reloads. It never grants
// update authority or retries an operation whose acknowledgement was lost.
export const coreUpdateRequestPending = () => activeRequests > 0;

export async function duringCoreUpdateRequest<T>(
  request: (submitted: (planId?: string) => void) => Promise<T>,
  preparation?: Preparation,
): Promise<T> {
  const token = Symbol();
  activeRequests += 1;
  if (preparation) {
    preparations.set(token, { ...preparation, submitted: false });
    refreshPreparation();
  }
  try {
    return await request((planId) => {
      if (preparation && preparations.has(token)) {
        if (planId) rememberSubmittedCoreUpdate(planId, preparation);
        preparations.set(token, { ...preparation, submitted: true });
        refreshPreparation();
      }
    });
  } finally {
    activeRequests -= 1;
    if (preparations.delete(token)) refreshPreparation();
  }
}
