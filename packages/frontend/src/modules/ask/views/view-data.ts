import type { AnswerView } from '@runtipi/common/schemas/theme/answer-view';
import type { WidgetRow, WidgetValue } from '@runtipi/common/schemas/widgets';

export const textOf = (value: WidgetValue | undefined) => (typeof value === 'string' ? value : '');
export const numberOf = (value: WidgetValue | undefined) => (typeof value === 'number' ? value : undefined);
/** The values and lists of one view by the names Orbis gave them. */
export function dataOf({ values, lists, types }: AnswerView) {
  return {
    text: (name: string) => textOf(values[`own.${name}`]),
    number: (name: string) => numberOf(values[`own.${name}`]),
    rows: (name = 'rows'): WidgetRow[] => lists[`own.${name}`] ?? [],
    typeOf: (field: string, name = 'rows') => types.lists[`own.${name}`]?.[field],
  };
}
export type ViewData = ReturnType<typeof dataOf>;

/** A name for React of every row, also when two rows are called the same. */
export function keysOf(names: readonly string[]) {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name} ${count}`;
  });
}

const known: [RegExp, string][] = [
  [/\/\.?trash(-\d+)?$/i, 'Trash'],
  [/\/(docker|containers|containerd)$/, 'Container storage'],
  [/^\/home$/, 'Home folders'],
];
/** A folder as people call it. Of a long path the last two parts are enough to tell it from the others. */
export function folderName(path: string) {
  if (!path.startsWith('/')) return path;
  const name = known.find(([is]) => is.test(path))?.[1];
  if (name) return name;
  const parts = path.split('/').filter(Boolean);
  if (parts.length < 3) return path;
  return parts[0] === 'home' && parts.length === 3 ? (parts[2] ?? path) : parts.slice(-2).join('/');
}

const day = 86_400_000;
const spans: [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', day],
  ['hour', 3_600_000],
  ['minute', 60_000],
];
export function fromNow(at: number, now: number) {
  const [unit, length] = spans.find(([, span]) => Math.abs(at - now) >= span) ?? ['minute', 60_000];
  return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(Math.round((at - now) / length), unit);
}
