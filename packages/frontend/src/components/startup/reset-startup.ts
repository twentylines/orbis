import { prefersReducedMotion } from '@/desktop/motion-setting';

const resetStartupKey = 'orbis-reset-startup-v1';
const resetStartupPhaseKey = 'orbis-reset-startup-phase-v1';
const resetStartupLifetime = 5 * 60 * 1000;
const resetStartupEvent = 'orbis-reset-startup-changed';

export function resetStartupPending(storage: Pick<Storage, 'getItem'>, now = Date.now()) {
  try {
    const raw = storage.getItem(resetStartupKey);
    if (!raw || raw.length > 16) return false;
    const started = Number(raw);
    return Number.isSafeInteger(started) && started > 0 && started <= now && now - started < resetStartupLifetime;
  } catch {
    return false;
  }
}

// Repeated status polls refresh the continuity marker. The visual clock
// starts only once, so reloading mid-reset cannot bring the sky back.
export const resetSkyDuration = 9400;
const orbitStart = 4350;
const minimumOrbit = 15_000;
export const minimumResetSkyDuration = resetSkyDuration + minimumOrbit;
const skyKey = 'orbis-reset-sky-start';
const holdKey = 'orbis-reset-sky-hold';
let hold: number | null = null;
// Navigation from Sentinel can take longer than the entrance animation.
// Start the visual clock when the dashboard actually mounts the scene.
export function startResetSky() {
  hold = null;
  try {
    if (!sessionStorage.getItem(skyKey)) {
      sessionStorage.setItem(skyKey, String(Date.now()));
      sessionStorage.removeItem(holdKey);
    }
    const saved = sessionStorage.getItem(holdKey);
    if (saved !== null) {
      const duration = Number(saved);
      if (Number.isSafeInteger(duration) && duration >= 0 && duration <= Math.max(minimumOrbit, resetElapsed() - orbitStart)) hold = duration;
    }
  } catch {
    // A reload may replay the entrance when storage is unavailable.
  }
}

// Hold the particle paths at full formation, while the orbit keeps moving.
export function resetParticleTime(elapsed: number) {
  const orbit = Math.max(0, elapsed - orbitStart);
  return (elapsed - Math.min(hold ?? orbit, orbit)) / resetSkyDuration;
}

// The first confirmed idle report lets the strands depart. Repeated checks
// and reloads must not extend the hold or replay the departure.
export function releaseResetSky() {
  const elapsed = resetElapsed();
  if (hold !== null || !elapsed) return;
  hold = Math.max(minimumOrbit, elapsed - orbitStart);
  try {
    sessionStorage.setItem(holdKey, String(hold));
  } catch {
    // The in-memory clock still covers this page.
  }
}

export function resetElapsed() {
  try {
    const start = Number(sessionStorage.getItem(skyKey));
    if (Number.isSafeInteger(start) && start > 0) return Math.max(0, Date.now() - start);
  } catch {
    // Storage may be blocked. The scene still runs in this document.
  }
  return 0;
}

// Only hold an already visible scene. Missing storage, a background tab
// or reduced effects must never delay opening setup.
export function remainingResetSky() {
  if (document.hidden || prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low') return 0;
  const elapsed = resetElapsed();
  return elapsed > 0 && hold !== null ? Math.max(0, resetSkyDuration + hold - elapsed) : 0;
}

export type ResetStartupPhase = 'accepted' | 'handoff';
export function beginResetStartup(phase: ResetStartupPhase = 'handoff') {
  try {
    const now = Date.now();
    const newScene = !resetStartupPending(sessionStorage, now);
    sessionStorage.setItem(resetStartupKey, String(now));
    sessionStorage.setItem(resetStartupPhaseKey, phase);
    if (newScene) sessionStorage.removeItem(skyKey);
  } catch {
    // Keep the current document covered even when same-tab storage is unavailable.
  }
  document.documentElement.dataset.orbisResetStartup = 'true';
  document.documentElement.dataset.orbisResetPhase = phase;
  window.dispatchEvent(new Event(resetStartupEvent));
}

export function completeResetStartup() {
  try {
    sessionStorage.removeItem(resetStartupKey);
    sessionStorage.removeItem(resetStartupPhaseKey);
    sessionStorage.removeItem(skyKey);
    sessionStorage.removeItem(holdKey);
  } catch {
    // The visual marker never changes reset authority or its completion receipt.
  }
  delete document.documentElement.dataset.orbisResetStartup;
  delete document.documentElement.dataset.orbisResetPhase;
  window.dispatchEvent(new Event(resetStartupEvent));
}

export const readResetStartup = () => document.documentElement.dataset.orbisResetStartup === 'true';
export const readResetStartupPhase = () =>
  readResetStartup() ? (document.documentElement.dataset.orbisResetPhase === 'accepted' ? ('accepted' as const) : ('handoff' as const)) : null;
export const resetStartupPhaseServerSnapshot = () => null;
export const resetStartupServerSnapshot = () => false;
export function subscribeResetStartup(changed: () => void) {
  window.addEventListener(resetStartupEvent, changed);
  return () => window.removeEventListener(resetStartupEvent, changed);
}

export const resetStartupBootstrap = `try{const t=Number(sessionStorage.getItem('${resetStartupKey}'));if(Number.isSafeInteger(t)&&t>0&&t<=Date.now()&&Date.now()-t<${resetStartupLifetime}){document.documentElement.dataset.orbisResetStartup='true';document.documentElement.dataset.orbisResetPhase=sessionStorage.getItem('${resetStartupPhaseKey}')==='accepted'?'accepted':'handoff'}}catch{}`;
