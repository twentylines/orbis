import { dashboardFetch } from '@/lib/dashboard-session-transport';
import type { ColourMode } from '@/desktop/colour-mode';
import { staysPlain } from './active-look';

/** Whose choice: the signed-in account, or the server's for everybody who is not signed in. */
export type Who = 'mine' | 'sign-in';
export type LookAddress = { id: string; name: string; version: string; api: number; url: string };
export type ThemeChoice = {
  theme: string | null;
  mode: ColourMode | null;
  scheme: string | null;
  look: LookAddress | null;
  problem?: { name: string; reason: string };
};
export type SentChoice = Pick<ThemeChoice, 'theme' | 'mode' | 'scheme'>;
export const orbisLook: SentChoice = { theme: null, mode: null, scheme: null };

const key = 'orbis-theme-expected';
const readExpected = (): Partial<Record<Who, boolean>> => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
};
/** Whether this browser saw a theme here last time. Only then the start waits for it. */
export const expectsTheme = (who: Who) => !staysPlain() && readExpected()[who] === true;
function remember(who: Who, themed: boolean) {
  const expected = readExpected();
  if (Boolean(expected[who]) === themed) return;
  const next = { ...expected, [who]: themed || undefined };
  try {
    if (next.mine || next['sign-in']) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
  } catch {
    // Without storage the theme only arrives a moment later.
  }
}

async function answer(response: Response): Promise<ThemeChoice> {
  if (response.ok) return (await response.json()) as ThemeChoice;
  const problem = (await response.json().catch(() => null)) as { message?: unknown } | null;
  throw new Error(typeof problem?.message === 'string' ? problem.message : 'The server did not answer.');
}
const limit = (signal?: AbortSignal) => AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10_000)]);

export async function readChoice(who: Who, signal?: AbortSignal): Promise<ThemeChoice> {
  const choice = await answer(await dashboardFetch(`/api/themes/${who}`, { credentials: 'same-origin', cache: 'no-store', signal: limit(signal) }));
  remember(who, choice.look !== null);
  return choice;
}
export async function sendChoice(choice: SentChoice): Promise<ThemeChoice> {
  const { theme, mode, scheme } = choice;
  const saved = await answer(
    await dashboardFetch('/api/themes/mine', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme, mode, scheme }),
      signal: limit(),
    }),
  );
  remember('mine', saved.look !== null);
  return saved;
}

let early: { who: Who; at: number; promise: Promise<ThemeChoice>; themed: boolean } | undefined;
/** Asked beside the first requests of a start, so that a theme costs no extra round trip. */
export function readChoiceEarly(who: Who) {
  if (staysPlain()) return;
  const promise = readChoice(who);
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
const usable = (who: Who) => (early?.who === who && Date.now() - early.at < 5000 ? early : undefined);
/** True once the early answer named a theme. */
export const knowsTheme = (who: Who) => usable(who)?.themed === true;
export function firstChoice(who: Who, signal: AbortSignal) {
  const ready = usable(who);
  early = undefined;
  return ready ? ready.promise : readChoice(who, signal);
}
