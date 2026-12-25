export type Level = 'error' | 'warning';
export type Message = { level: Level; compatibility?: true; file: string; line: number; column: number; message: string; fix: string };
export type Place = { line: number; column: number };
export type Report = (place: Place, message: string, fix: string, level?: Level | 'compatibility') => void;

const most = 100;
class TooManyProblems extends Error {}

/** Warnings beyond the limit are left out. Errors never are: the last one that fits ends the check. */
export function createReport(file: string, messages: Message[]): Report {
  const count = { error: 0, warning: 0 };
  return ({ line, column }, message, fix, kind = 'error') => {
    const level = kind === 'compatibility' ? 'error' : kind;
    if (++count[level] > most) {
      if (level === 'warning') return;
      messages.push({ level, file, line, column, message: 'There are more problems in this file.', fix: 'Fix the ones above first.' });
      throw new TooManyProblems();
    }
    messages.push({ level, file, line, column, message, fix, ...(kind === 'compatibility' && { compatibility: true }) });
  };
}

/** Runs a check that may end early because a file has too many errors. */
export function untilTooMany<Result>(check: () => Result, otherwise: () => Result): Result {
  try {
    return check();
  } catch (error) {
    if (error instanceof TooManyProblems) return otherwise();
    throw error;
  }
}

export const formatMessage = ({ level, file, line, column, message, fix }: Message) => `${file}:${line}:${column} ${level}: ${message} ${fix}`;

/** Names come from people, so a lookup must not find what every object inherits. */
export const own = <Value>(record: Readonly<Record<string, Value>>, key: string): Value | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** A path inside the folder, or null for anything that points somewhere else. */
export function assetPath(value: string): string | null {
  const path = value.startsWith('./') ? value.slice(2) : value;
  return /^assets\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(path) && !path.includes('..') ? path : null;
}
