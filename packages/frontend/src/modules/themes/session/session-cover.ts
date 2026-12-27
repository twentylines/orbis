import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { currentLook, useLook } from '../active-look';

export type SessionTemplate = 'startup' | 'shutdown';
export type CoverState = {
  template: SessionTemplate;
  reason: 'logon' | 'logout' | 'suspend' | 'off' | 'restart' | 'reconnect' | 'update' | 'update-undone';
  /** What happens now, in the words of Orbis. */
  step: string;
  target?: 'orbis' | 'server' | undefined;
  afterRestart?: boolean | undefined;
  progress?: number | undefined;
  problem?: string | undefined;
  /** Orbis stopped trying. */
  failed?: boolean | undefined;
  /** It happened. Scenes come to their end now, and the last one stays. */
  over?: boolean | undefined;
  /** What is behind it can be used. The cover goes once its scenes are at their end. */
  ready?: boolean | undefined;
  /** Only while Orbis is suspended. */
  wake?: (() => void) | undefined;
  waking?: boolean | undefined;
};
export type Cover = CoverState & { id: number; look: string | undefined; played: boolean };
export type CoverHandle = { update: (state: Partial<CoverState>) => void; end: () => void; open: () => boolean };
type Entry = { cover: Cover; skipped: (() => void) | undefined };

let entries: Entry[] = [];
let count = 0;
let afterwards: (() => void) | undefined;
let greeting = false;
const waiting: (() => void)[] = [];
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const read = () => entries.at(-1)?.cover ?? null;
export const currentCover = read;
const none = () => null;
export const useCover = () => useSyncExternalStore(subscribe, read, none);

/** Whether the look on the screen draws this itself. A look that changed in between does not finish the goodbye of another one; one that was not there yet joins. */
export const drawsCover = ({ template, look }: Pick<Cover, 'template' | 'look'>) => {
  const now = currentLook();
  return Boolean(now?.theme?.screens?.[template]) && (template === 'startup' || look === undefined || now?.id === look);
};

/** The theme covers the screen now. What Orbis would draw below it stays away, because a dialog there hides the one of the theme from screen readers. */
export function useCovered() {
  const cover = useCover();
  useLook();
  return Boolean(cover && drawsCover(cover));
}

function changed() {
  if (!saysGoodbye()) for (const done of waiting.splice(0)) done();
  if (!entries.length) {
    const run = afterwards;
    afterwards = undefined;
    run?.();
    welcome();
  }
  for (const listener of listeners) listener();
}
const set = (id: number, state: Partial<Cover>) => {
  entries = entries.map((entry) => (entry.cover.id === id ? { ...entry, cover: { ...entry.cover, ...state } } : entry));
  changed();
};
const remove = (id: number) => {
  if (!entries.some(({ cover }) => cover.id === id)) return;
  entries = entries.filter(({ cover }) => cover.id !== id);
  changed();
};

/**
 * Tells the look that a session, the server or an update begins or ends. What happens never waits for it, and the look of Orbis ignores it.
 * `played` joins in the middle: it starts with its last scene, and below whatever already covers the screen.
 */
export function openCover(state: CoverState, skipped?: () => void, played = false): CoverHandle {
  const id = ++count;
  if (state.template === 'shutdown' && !['logout', 'reconnect'].includes(state.reason) && !played) publishThemeSound('session.shutdown');
  const entry = { cover: { ...state, id, look: currentLook()?.id, played }, skipped };
  entries = played ? [entry, ...entries] : [...entries, entry];
  changed();
  const update = (next: Partial<CoverState>) => {
    const entry = entries.find(({ cover }) => cover.id === id);
    if (!entry) return;
    if ((next.ready ?? entry.cover.ready) && !drawsCover(entry.cover)) remove(id);
    else set(id, next);
  };
  return { update, end: () => remove(id), open: () => entries.some(({ cover }) => cover.id === id) };
}
/** Somebody pressed Skip, the scenes are over or the template broke. The screen of Orbis stands behind it. */
export function closeCover(id: number, skipped = false) {
  const entry = entries.find(({ cover }) => cover.id === id);
  remove(id);
  if (skipped) entry?.skipped?.();
}
export function coverPlayed(id: number) {
  if (entries.some(({ cover }) => cover.id === id && !cover.played)) set(id, { played: true });
}

const saysGoodbye = () => entries.some(({ cover }) => cover.template === 'shutdown' && !cover.played && drawsCover(cover));
/** Undefined when nothing is playing, so that an ordinary start loses no time. A goodbye that hangs holds nobody up. */
export function goodbyePlayed(): Promise<void> | undefined {
  if (!saysGoodbye()) return undefined;
  return new Promise((done) => {
    waiting.push(done);
    window.setTimeout(done, 5000);
  });
}
/** The look stays for as long as something covers the screen, also when the page behind it is gone. */
export function afterCover(run: () => void) {
  if (!entries.length) return run();
  afterwards = run;
}
export const keepAfterCover = () => {
  afterwards = undefined;
};

const unsaid = {
  target: undefined,
  afterRestart: undefined,
  progress: undefined,
  problem: undefined,
  failed: undefined,
  over: undefined,
  wake: undefined,
  waking: undefined,
};
/** For screens that know their state all the time. Null ends it at once, except when it was ready before: then its scenes come to their end. */
export function useSessionCover(
  state: CoverState | null,
  { wake, skipped, played }: { wake?: () => void; skipped?: () => void; played?: boolean } = {},
) {
  const handle = useRef<{ cover: CoverHandle; ready: boolean } | null>(null);
  const asks = useRef({ wake, skipped });
  asks.current = { wake, skipped };
  const [wakes, middle] = [wake !== undefined, useRef(played).current];
  const key = state && JSON.stringify(state);
  useLayoutEffect(() => {
    const now: CoverState | null = key ? JSON.parse(key) : null;
    if (now && wakes) now.wake = () => asks.current.wake?.();
    if (now && handle.current) handle.current.cover.update({ ...unsaid, ...now });
    else if (now) handle.current = { cover: openCover(now, () => asks.current.skipped?.(), middle), ready: false };
    else if (handle.current) {
      if (!handle.current.ready) handle.current.cover.end();
      handle.current = null;
    }
    if (handle.current) handle.current.ready = now?.ready === true;
  }, [key, wakes, middle]);
  useLayoutEffect(
    () => () => {
      if (!handle.current?.ready) handle.current?.cover.end();
      handle.current = null;
    },
    [],
  );
}

let session: CoverHandle | undefined;
let starting = false;
let greeted = false;
/** The startup sound belongs to the desktop, so it waits until nothing covers it. */
function welcome() {
  if (!greeting || entries.length) return;
  greeting = false;
  publishThemeSound('session.startup');
}
/** A page that starts by itself, after a reload, greets once as well, but only with the look it started in. */
export function greet(dressed: boolean) {
  if (!greeted && dressed) greeting = true;
  greeted = true;
  welcome();
}
/** The person signs in or out. Returns the end of this cover only: a page that goes may not end the goodbye that is on the screen by then. */
export function coverSession(state: CoverState) {
  greeting = false;
  session?.end();
  if (state.reason === 'logon') publishThemeSound('session.login');
  starting = state.template === 'startup';
  const mine = openCover(state);
  session = mine;
  return () => {
    if (session === mine) endSessionCover();
  };
}
export const updateSessionCover = (state: Partial<CoverState>) => session?.update(state);
export function endSessionCover() {
  starting = false;
  greeting = false;
  session?.end();
  session = undefined;
}
export function sessionReady() {
  if (starting) greeted = greeting = true;
  starting = false;
  session?.update({ ready: true });
  session = undefined;
  welcome();
}

export type Person = { user?: string | undefined; server?: string | undefined };
let person: Person = {};
/** The names on session screens, which show while nobody can ask the server. */
export const coverPerson = () => person;
export const rememberCoverPerson = (known: Person) => {
  person = { ...person, ...known };
};

export type Arrival = Pick<CoverState, 'reason' | 'problem'>;
const [arrivalKey, restartedKey] = ['orbis-session-arrival', 'orbis-restarted'];
const reasons: readonly string[] = ['logon', 'suspend', 'off', 'restart', 'update', 'update-undone'] satisfies CoverState['reason'][];
/** The next page of this tab continues what this one covered. */
export function rememberArrival({ reason, problem }: Arrival) {
  if (!currentLook()?.theme) return;
  try {
    if (reason !== 'logon') localStorage.setItem(restartedKey, '1');
    sessionStorage.setItem(arrivalKey, JSON.stringify({ reason, problem: problem?.slice(0, 300), at: Date.now() }));
  } catch {
    // Without storage the next page starts as after any reload.
  }
}
export function takeArrival(): Arrival | null {
  try {
    const written = sessionStorage.getItem(arrivalKey);
    sessionStorage.removeItem(arrivalKey);
    const { reason, problem, at } = JSON.parse(written ?? 'null') ?? {};
    if (!reasons.includes(reason) || !(Date.now() - at < 120_000)) return null;
    return { reason, ...(typeof problem === 'string' && { problem }) };
  } catch {
    return null;
  }
}
/** Whether Orbis was started since this browser last saw it. True once. */
export function takeRestarted() {
  try {
    const restarted = localStorage.getItem(restartedKey) !== null;
    if (restarted) localStorage.removeItem(restartedKey);
    return restarted;
  } catch {
    return false;
  }
}
