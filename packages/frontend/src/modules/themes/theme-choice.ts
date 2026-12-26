import type { ColourMode } from '@/desktop/colour-mode';
import { requestJson } from '@/lib/dashboard-json';
import { forgetFirstScreen, raiseEmptyScreen } from './first-screen/first-screen';
import { noteOperator, staysPlain, type Who } from './active-look';
import { expectedKey, lastSeen, readExpected } from './expected-theme';

export type LookAddress = { id: string; name: string; version: string; api: number; url: string; isReviewed?: boolean };
export type ThemeChoice = {
  theme: string | null;
  mode: ColourMode | null;
  scheme: string | null;
  look: LookAddress | null;
  problem?: { name: string; reason: string };
};
export type SentChoice = Pick<ThemeChoice, 'theme' | 'mode' | 'scheme'>;
export const orbisLook: SentChoice = { theme: null, mode: null, scheme: null };

/** Whether this browser saw a theme here last time. Only then the start waits for it. */
export const expectsTheme = (who: Who) => !staysPlain(who) && readExpected()[who] === true;
function remember(who: Who, themed: boolean) {
  if (!themed) forgetFirstScreen();
  // The sign-in page wears the look of the account that used this browser last.
  const next = { ...readExpected(), [who]: themed || undefined, ...(who === 'mine' && { 'sign-in': themed || undefined }), last: who };
  try {
    if (next.mine || next['sign-in']) localStorage.setItem(expectedKey, JSON.stringify(next));
    else localStorage.removeItem(expectedKey);
  } catch {
    // Without storage the theme only arrives a moment later.
  }
}

const changedKey = 'orbis-theme-changed';
function tellOtherTabs() {
  try {
    localStorage.setItem(changedKey, String(Date.now()));
  } catch {
    // The other tabs ask again when somebody comes back to them.
  }
}
/** The assistant answered and may have chosen another theme for this account on the server. */
export const choiceMayDiffer = () => window.dispatchEvent(new Event(changedKey));
export function onChoiceElsewhere(changed: () => void) {
  const stored = ({ key, newValue }: StorageEvent) => {
    if (key === changedKey && newValue) changed();
  };
  window.addEventListener('storage', stored);
  window.addEventListener(changedKey, changed);
  return () => {
    window.removeEventListener('storage', stored);
    window.removeEventListener(changedKey, changed);
  };
}

const ask = (who: Who, request: { method?: string; body?: unknown; signal?: AbortSignal; keepalive?: boolean } = {}) =>
  requestJson(`/api/themes/${who}`, {
    ...request,
    timeout: 10_000,
    refused: async (response) => {
      const problem = (await response.json().catch(() => null)) as { message?: unknown } | null;
      return new Error(typeof problem?.message === 'string' ? problem.message : 'The server did not answer.');
    },
  }) as Promise<ThemeChoice & { manage?: boolean; decides?: unknown }>;

export async function readChoice(who: Who, signal?: AbortSignal): Promise<ThemeChoice> {
  const asked = who === 'sign-in' ? window.orbisFirstLook : undefined;
  window.orbisFirstLook = undefined;
  const {
    manage,
    decides: _decides,
    ...choice
  }: Awaited<ReturnType<typeof ask>> = await (asked?.catch(() => ask(who, { signal })) ?? ask(who, { signal }));
  noteOperator(manage === true);
  remember(who, choice.look !== null);
  return choice;
}
const choosingKey = 'orbis-theme-choosing';
const choosingTime = 15_000;
/** A choice on its way to the server. A page that is loaded again meanwhile sends it once more, before it asks for the look. */
export function noteChoosing(choice: SentChoice | null) {
  try {
    if (choice)
      sessionStorage.setItem(choosingKey, JSON.stringify({ theme: choice.theme, mode: choice.mode, scheme: choice.scheme, at: Date.now() }));
    else sessionStorage.removeItem(choosingKey);
  } catch {
    // Without storage only a reload in this very moment misses it.
  }
}
function takeChoosing(): SentChoice | null {
  try {
    const { at, theme, mode, scheme } = JSON.parse(sessionStorage.getItem(choosingKey) ?? 'null') ?? {};
    noteChoosing(null);
    return Math.abs(Date.now() - at) < choosingTime ? { theme, mode, scheme } : null;
  } catch {
    return null;
  }
}
export async function sendChoice(choice: SentChoice): Promise<ThemeChoice> {
  noteChoosing(choice);
  const { theme, mode, scheme } = choice;
  try {
    // The page may be left the moment after somebody chose.
    const saved = await ask('mine', { method: 'PUT', body: { theme, mode, scheme }, keepalive: true });
    remember('mine', saved.look !== null);
    tellOtherTabs();
    return saved;
  } finally {
    noteChoosing(null);
  }
}
/** The look of a page that starts. */
function askFirst(who: Who, signal?: AbortSignal) {
  const chosen = takeChoosing();
  return chosen && who === 'mine' ? sendChoice(chosen).catch(() => readChoice(who, signal)) : readChoice(who, signal);
}

let early: { who: Who; at: number; promise: Promise<ThemeChoice>; themed: boolean } | undefined;
/** Asked beside the first requests of a start, so that a theme costs no extra round trip. */
export function readChoiceEarly(who: Who) {
  if (staysPlain(who)) return;
  const promise = askFirst(who);
  const entry = { who, at: Date.now(), promise, themed: false };
  early = entry;
  promise.then(
    ({ look }) => {
      entry.themed = look !== null;
      if (look) void import('./loader/theme-loader').catch(() => undefined);
    },
    () => {
      if (early === entry) early = undefined;
    },
  );
}
const askTime = 1000;
/**
 * A browser that has not shown a theme yet asks for the look beside the session, so that it starts with it. The page then stays
 * empty until the theme is there, instead of showing the look of Orbis first.
 */
export function readFirstLook(likely: Who) {
  const isNew = !lastSeen();
  if (isNew && !usable(likely)) readChoiceEarly(likely);
  return async (who: Who) => {
    if (!isNew || who !== likely) readChoiceEarly(who);
    if (!isNew || !early) return;
    const answer = early.promise.catch(() => null);
    const choice = await Promise.race([answer, new Promise<null>((done) => setTimeout(done, askTime, null))]);
    if (choice?.look) raiseEmptyScreen(choice.look.url, choice.scheme);
  };
}
const usable = (who: Who) => (early?.who === who && Date.now() - early.at < 5000 ? early : undefined);
/** True once the early answer named a theme. */
export const knowsTheme = (who: Who) => usable(who)?.themed === true;
export function firstChoice(who: Who, signal: AbortSignal) {
  const ready = usable(who);
  early = undefined;
  return ready ? ready.promise : askFirst(who, signal);
}
