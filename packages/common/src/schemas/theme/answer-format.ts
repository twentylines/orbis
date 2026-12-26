import type { WidgetRow } from '../widgets.js';
export type Figure = { number: string; unit: string };
type Write = (value: number) => Figure;
const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
const digits = (count: number) => new Intl.NumberFormat(undefined, { minimumFractionDigits: count, maximumFractionDigits: count });

export function sizesIn(values: readonly number[], suffix = ''): Write {
  const known = values.filter((value) => value > 0);
  const [largest, smallest] = [Math.max(...known, 0), Math.min(...known, Number.MAX_VALUE)];
  let step = 0;
  while (step < units.length - 1 && largest / 1024 ** step >= 1000) step += 1;
  if (step > 1 && smallest / 1024 ** step < 0.1 && largest / 1024 ** (step - 1) < 10_000) step -= 1;
  const precision = step && largest / 1024 ** step < 100 && smallest / 1024 ** step < 10 ? 1 : 0;
  const written = digits(precision);
  const smallestShown = 10 ** -precision;
  return (value) => {
    const amount = value / 1024 ** step;
    const number = amount > 0 && amount < smallestShown / 2 ? `<${written.format(smallestShown)}` : written.format(amount);
    return { number, unit: `${units[step]}${suffix}` };
  };
}

export function figuresIn(type: string | undefined, values: readonly number[]): Write {
  if (type === 'bytes') return sizesIn(values);
  if (type === 'rate') return sizesIn(values, '/s');
  if (type === 'percent') return (value) => ({ number: value > 0 && value < 1 ? '<1' : String(Math.round(value)), unit: '%' });
  const plain = new Intl.NumberFormat(undefined, { maximumFractionDigits: Math.max(...values, 0) < 100 ? 1 : 0 });
  return (value) => ({ number: plain.format(value), unit: '' });
}

export type Day = { at: number; state: 'success' | 'warning' | 'error' | 'none' | 'next' };
export function daysOf(moments: readonly WidgetRow[], now: number, next: number | undefined, count: number): Day[] {
  const start = (at: number) => new Date(at).setHours(0, 0, 0, 0);
  const today = start(now);
  const days = Array.from({ length: count }, (_, index): Day => {
    const date = new Date(today);
    const at = date.setDate(date.getDate() - (count - 1 - index));
    const made = moments.filter((moment) => start(typeof moment.at === 'number' ? moment.at : 0) === at);
    const worst = made.find(({ level }) => level !== 'success') ?? made[0];
    return { at, state: worst ? (worst.level as Day['state']) : 'none' };
  });
  return next === undefined ? days : [...days, { at: next, state: 'next' }];
}
