import type { ReactNode } from 'react';
import type { AppLaunchRequest } from '@/desktop/app-window-state';
import type { Verb } from './understand';

export type KnownApp = {
  key: string;
  urn: string;
  name: string;
  status: string;
  detail: string;
  icon: ReactNode;
  path: string;
  request?: AppLaunchRequest;
  reason?: string;
  /** The paired server it runs on. */
  place?: string;
  /** Choosing it shows this paired server everywhere in Orbis. */
  server?: string;
  versions?: { from: string; to: string };
};
export type AskAct =
  | { kind: 'go'; path: string }
  | { kind: 'launch'; request: AppLaunchRequest; tab?: boolean }
  | { kind: 'link'; url: string }
  | { kind: 'server'; id: string }
  | { kind: 'copy'; text: string }
  | { kind: 'store'; query: string }
  | { kind: 'conversation'; id: string }
  | { kind: 'set'; set: () => void }
  | { kind: 'do'; verb: Verb; app: KnownApp }
  | { kind: 'update-all'; apps: KnownApp[] }
  | { kind: 'ask' }
  | { kind: 'earlier' };
export type AskRow = {
  id: string;
  label: string;
  detail?: string;
  /** The detail where there is only room for a word. */
  short?: string;
  /** The paired server it belongs to. */
  place?: string;
  /** What else can be done with it, for the best result of the card. */
  actions?: AskRow[];
  icon: ReactNode;
  /** A share of a hundred, shown as a small bar. */
  meter?: number;
  /** A switch, or one of several choices of which the current one is ticked. */
  control?: { kind: 'switch' | 'choice'; on: boolean; busy?: boolean };
  act: AskAct;
  /** One more thing this row can do, on its right side. */
  side?: { label: string; icon: ReactNode; act: () => void };
};
