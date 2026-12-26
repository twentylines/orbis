import type { ColourMode } from '@/desktop/colour-mode';
import { requestJson } from '@/lib/dashboard-json';
import { noteOperator, staysPlain, type Who } from './active-look';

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
const readExpected = (): Partial<Record<Who, boolean>> & { last?: Who } => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
};
/** Whether this browser saw a theme here last time. Only then the start waits for it. */
export const expectsTheme = (who: Who) => !staysPlain(who) && readExpected()[who] === true;
/** Whose theme this browser showed last. Undefined when it was the look of Orbis. */
export const lastSeen = () => {
  const { last, ...expected } = readExpected();
  return last && expected[last] ? last : undefined;
};
function remember(who: Who, themed: boolean) {
  const expected = readExpected();
  if (Boolean(expected[who]) === themed && (expected.last === who || !(expected.mine || expected['sign-in']))) return;
  const next = { ...expected, [who]: themed || undefined, last: who };
  try {
    if (next.mine || next['sign-in']) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
  } catch {
    // Without storage the theme only arrives a moment later.
  }
}

const ask = (who: Who, request: { method?: string; body?: unknown; signal?: AbortSignal } = {}) =>
  requestJson(`/api/themes/${who}`, {
    ...request,
    timeout: 10_000,
    refused: async (response) => {
      const problem = (await response.json().catch(() => null)) as { message?: unknown } | null;
      return new Error(typeof problem?.message === 'string' ? problem.message : 'The server did not answer.');
    },
  }) as Promise<ThemeChoice & { manage?: boolean }>;

export async function readChoice(who: Who, signal?: AbortSignal): Promise<ThemeChoice> {
  const { manage, ...choice } = await ask(who, { signal });
  noteOperator(manage === true);
  remember(who, choice.look !== null);
  return choice;
}
export async function sendChoice({ theme, mode, scheme }: SentChoice): Promise<ThemeChoice> {
  const saved = await ask('mine', { method: 'PUT', body: { theme, mode, scheme } });
  remember('mine', saved.look !== null);
  return saved;
}

let early: { who: Who; at: number; promise: Promise<ThemeChoice>; themed: boolean } | undefined;
/** Asked beside the first requests of a start, so that a theme costs no extra round trip. */
export function readChoiceEarly(who: Who) {
  if (staysPlain(who)) return;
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
