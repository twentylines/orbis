import { useSyncExternalStore } from 'react';
import type { DesktopPreferences } from '@/desktop/preferences';
import { anyLook } from './setup-looks';

/** What the signed-in workspace lends to the setup, which stays on screen from the account to Home. */
export type SetupWorkspace = {
  preferences: DesktopPreferences;
  origin: 'fresh' | 'runtipi';
  operator: boolean;
  username: string;
  ready: boolean;
  complete: (name: string, draft: DesktopPreferences, prepare: () => Promise<boolean>) => Promise<void>;
  /** Offers a newer Orbis on Home. */
  offerUpdate: () => void;
};
export type SetupLook = Pick<DesktopPreferences, 'preset' | 'mode'>;
type Session = {
  look: SetupLook;
  /** The first account of this server does not exist yet. */
  register: boolean;
  workspace: SetupWorkspace | null;
  /** The setup is on screen, so no other loading screen may come over it. */
  covers: boolean;
  /** The part of the page where a restore or a move draws its steps. */
  panel: HTMLElement | null;
  step: 'restore' | 'transfer' | null;
};

let session: Session = {
  look: { preset: anyLook(), mode: 'dark' },
  register: false,
  workspace: null,
  covers: false,
  panel: null,
  step: null,
};
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const setupSession = () => session;
export function changeSetup(change: Partial<Session>) {
  session = { ...session, ...change };
  for (const listener of listeners) listener();
}
export const useSetup = () => useSyncExternalStore(subscribe, setupSession, setupSession);
const wanted = () => session.register || session.workspace !== null || session.covers;
export const useSetupWanted = () => useSyncExternalStore(subscribe, wanted, () => false);
const covers = () => session.covers;
export const useSetupCovers = () => useSyncExternalStore(subscribe, covers, () => false);

export const setupDraft = (preferences: DesktopPreferences, look: SetupLook): DesktopPreferences => ({
  ...preferences,
  ...look,
  appearance: { ...preferences.appearance, accent: null },
});

/** The account exists before its workspace has loaded. */
export function setupWorkspace(signal: AbortSignal) {
  return new Promise<SetupWorkspace>((resolve, reject) => {
    let stop = () => undefined as undefined;
    const check = () => {
      if (!session.workspace?.ready) return;
      stop();
      resolve(session.workspace);
    };
    const unsubscribe = subscribe(check);
    const fail = () => {
      stop();
      reject(new Error('Your workspace did not load.'));
    };
    stop = () => {
      unsubscribe();
      signal.removeEventListener('abort', fail);
      return undefined;
    };
    signal.addEventListener('abort', fail, { once: true });
    check();
  });
}
