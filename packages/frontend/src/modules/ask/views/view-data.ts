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

export type Figure = { number: string; unit: string };
type Write = (value: number) => Figure;
const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
const digits = (count: number) => new Intl.NumberFormat(undefined, { minimumFractionDigits: count, maximumFractionDigits: count });

/** One unit for everything in a view, so that its numbers can be compared at a glance. */
export function sizesIn(values: readonly number[], suffix = ''): Write {
  const known = values.filter((value) => value > 0);
  const [largest, smallest] = [Math.max(...known, 0), Math.min(...known, Number.MAX_VALUE)];
  let step = 0;
  while (step < units.length - 1 && largest / 1024 ** step >= 1000) step += 1;
  if (step > 1 && smallest / 1024 ** step < 0.1 && largest / 1024 ** (step - 1) < 10_000) step -= 1;
  const written = digits(step && largest / 1024 ** step < 100 && smallest / 1024 ** step < 10 ? 1 : 0);
  return (value) => ({ number: written.format(value / 1024 ** step), unit: `${units[step]}${suffix}` });
}

export function figuresIn(type: string | undefined, values: readonly number[]): Write {
  if (type === 'bytes') return sizesIn(values);
  if (type === 'rate') return sizesIn(values, '/s');
  if (type === 'percent') return (value) => ({ number: value > 0 && value < 1 ? '<1' : String(Math.round(value)), unit: '%' });
  const plain = new Intl.NumberFormat(undefined, { maximumFractionDigits: Math.max(...values, 0) < 100 ? 1 : 0 });
  return (value) => ({ number: plain.format(value), unit: '' });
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

export type Day = { at: number; state: 'success' | 'warning' | 'error' | 'none' | 'next' };
/** One place for each day up to today, and one more for the next backup. */
export function daysOf(moments: readonly WidgetRow[], now: number, next: number | undefined, count: number): Day[] {
  const start = (at: number) => new Date(at).setHours(0, 0, 0, 0);
  const today = start(now);
  const days = Array.from({ length: count }, (_, index): Day => {
    const date = new Date(today);
    const at = date.setDate(date.getDate() - (count - 1 - index));
    const made = moments.filter((moment) => start(numberOf(moment.at) ?? 0) === at);
    const worst = made.find(({ level }) => level !== 'success') ?? made[0];
    return { at, state: worst ? (worst.level as Day['state']) : 'none' };
  });
  return next === undefined ? days : [...days, { at: next, state: 'next' }];
}
