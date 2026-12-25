export type Level = 'error' | 'warning';
export type Message = { level: Level; file: string; line: number; column: number; message: string; fix: string };
export type Place = { line: number; column: number };
export type Report = (place: Place, message: string, fix: string, level?: Level) => void;

export function createReport(file: string, messages: Message[]): Report {
  return ({ line, column }, message, fix, level = 'error') => {
    if (messages.length < 200) messages.push({ level, file, line, column, message, fix });
  };
}

export const formatMessage = ({ level, file, line, column, message, fix }: Message) => `${file}:${line}:${column} ${level}: ${message} ${fix}`;

/** A path inside the folder, or null for anything that points somewhere else. */
export function assetPath(value: string): string | null {
  const path = value.startsWith('./') ? value.slice(2) : value;
  return /^assets\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(path) && !path.includes('..') ? path : null;
}
