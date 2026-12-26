import type { FormatValue } from '../template-view.js';
import type { WidgetRow, WidgetValue } from '../widgets.js';
import type { ValueType } from './registry.js';
import { ownPrefix } from './widget-source.js';

export const inputKinds = ['slider', 'number', 'switch', 'choice', 'text', 'date', 'time'] as const;
export const inputLimits = {
  inputs: 12,
  formulas: 24,
  formula: 200,
  label: 60,
  unit: 12,
  text: 200,
  options: 40,
  number: 1e12,
  steps: 10_000,
} as const;
export type ViewInput = { label: string; optional?: true } & (
  | { kind: 'slider'; min: number; max: number; step: number; unit?: string; value: number }
  | { kind: 'number'; min?: number; max?: number; step?: number; unit?: string; value?: string }
  | { kind: 'switch'; value: boolean }
  | { kind: 'choice'; options: (string | number)[]; list?: string; value: string | number }
  | { kind: 'text'; length: number; placeholder?: string; value?: string }
  | { kind: 'date' | 'time'; min?: string; max?: string; value?: string }
);
export type Given = string | number | boolean;

const operations = [
  '+',
  '-',
  '*',
  '/',
  '=',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'has',
  'and',
  'or',
  'not',
  'round',
  'min',
  'max',
  'days',
  'day',
  'clock',
] as const;
type Operation = (typeof operations)[number];
export type Formula =
  | { is: string | number }
  | { value: string }
  | { field: string }
  | { all: 'sum' | 'count' | 'min' | 'max'; list: string; field?: string }
  | { do: Operation; with: Formula[] };
export type ViewFormula = { name?: string; list?: string; formula: Formula };

export class Refused extends Error {
  constructor(
    message: string,
    readonly fix: string,
  ) {
    super(message);
  }
}
export const isName = (name: string) => /^[a-z][a-z0-9_-]{0,39}$/i.test(name);
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const inputNames: Record<ViewInput['kind'], readonly string[]> = {
  slider: ['min', 'max', 'step', 'unit', 'value'],
  number: ['min', 'max', 'step', 'unit', 'value', 'optional'],
  switch: ['value'],
  choice: ['options', 'value'],
  text: ['length', 'placeholder', 'value', 'optional'],
  date: ['min', 'max', 'value', 'optional'],
  time: ['min', 'max', 'value', 'optional'],
};

function readInput(name: string, source: unknown, lists: Record<string, WidgetRow[]>): ViewInput {
  const refuse = (message: string, fix: string): never => {
    throw new Refused(`"${name}" ${message}`, fix);
  };
  if (!isRecord(source)) return refuse('is not an object.', 'Write { "kind": "slider", "label": "People", "min": 1, "max": 12 }.');
  const kind = inputKinds.find((one) => one === source.kind) ?? refuse('has no known kind.', `Use ${inputKinds.join(', ')}.`);
  const known = ['kind', 'label', ...inputNames[kind]];
  for (const key of Object.keys(source)) if (!known.includes(key)) refuse(`cannot have "${key}".`, `A ${kind} takes ${known.join(', ')}.`);
  const words = (key: string, most: number) => {
    const found = source[key];
    if (found === undefined) return undefined;
    if (typeof found !== 'string' || !found.trim() || found.length > most || /[\r\n]/.test(found))
      return refuse(`has a ${key} that cannot be used.`, `Write one line of at most ${most} characters.`);
    return found.trim();
  };
  const number = (key: string) => {
    const found = source[key];
    if (found === undefined) return undefined;
    if (typeof found !== 'number' || !Number.isFinite(found) || Math.abs(found) > inputLimits.number)
      return refuse(`has a ${key} that is not a usable number.`, 'Write a number without quotes, at most 1e12.');
    return found;
  };
  const label = words('label', inputLimits.label) ?? refuse('has no label.', 'Add "label", the words a person reads.');
  if (source.optional !== undefined && typeof source.optional !== 'boolean') refuse('has an optional that is not true or false.', 'Write true.');
  const shared = { label, ...(source.optional === true && { optional: true as const }) };
  const given = <Value>(key: string, value: Value | undefined) => (value === undefined ? {} : { [key]: value });
  const range = () => {
    const [min, max, step] = [number('min'), number('max'), number('step')];
    if (min !== undefined && max !== undefined && min >= max) refuse('has a min that is not below its max.', 'Swap or change them.');
    if (step !== undefined && step <= 0) refuse('has a step that is not above 0.', 'Write for example "step": 1.');
    return { min, max, step };
  };
  const input = ((): ViewInput => {
    switch (kind) {
      case 'slider': {
        const { min, max, step = 1 } = range();
        if (min === undefined || max === undefined) return refuse('needs min and max.', 'Add both, or use the kind "number".');
        if (Math.floor((max - min) / step) < 1 || (max - min) / step > inputLimits.steps)
          refuse('has a step that does not fit its range.', `A slider has 1 to ${inputLimits.steps} steps.`);
        return {
          ...shared,
          kind,
          min,
          max,
          step,
          ...given('unit', words('unit', inputLimits.unit)),
          value: Number((min + Math.round(((number('value') ?? min) - min) / step) * step).toPrecision(12)),
        };
      }
      case 'number': {
        const value = number('value');
        const { min, max, step } = range();
        const limits = { ...given('min', min), ...given('max', max), ...given('step', step), ...given('unit', words('unit', inputLimits.unit)) };
        return { ...shared, kind, ...limits, ...given('value', value === undefined ? undefined : String(value)) };
      }
      case 'switch':
        if (source.value !== undefined && typeof source.value !== 'boolean')
          refuse('starts with something else than true or false.', 'Write true or false.');
        return { ...shared, kind, value: source.value === true };
      case 'choice': {
        const list = typeof source.options === 'string' ? ownPrefix + source.options : undefined;
        const rows = list ? (Object.hasOwn(lists, list) ? lists[list] : undefined) : undefined;
        if (list && !rows)
          refuse(
            `takes its options from "${source.options}", which is not a list.`,
            'Write the options as ["Small", "Large"], or name a list in "data".',
          );
        const options = (rows ? rows.map(({ title }) => title) : source.options) as (string | number)[];
        const fits =
          Array.isArray(options) &&
          options.length >= 2 &&
          options.length <= inputLimits.options &&
          new Set(options.map(String)).size === options.length &&
          (options.every((one) => typeof one === 'number' && Number.isFinite(one)) ||
            options.every((one) => typeof one === 'string' && one.trim() && one.length <= inputLimits.label && !/[\r\n]/.test(one)));
        if (!fits)
          refuse(
            'has options that cannot be offered.',
            `Give 2 to ${inputLimits.options} different texts of at most ${inputLimits.label} characters, or numbers. A list needs a title in every entry.`,
          );
        return { ...shared, kind, options, ...given('list', list), value: (source.value ?? options[0]) as string | number };
      }
      case 'text': {
        const length = number('length') ?? 80;
        if (!Number.isInteger(length) || length < 1 || length > inputLimits.text)
          refuse('has a length that cannot be used.', `Write a whole number from 1 to ${inputLimits.text}.`);
        return {
          ...shared,
          kind,
          length,
          ...given('placeholder', words('placeholder', inputLimits.label)),
          ...given('value', words('value', length)),
        };
      }
      default:
        return { ...shared, kind, ...given('min', words('min', 10)), ...given('max', words('max', 10)), ...given('value', words('value', 10)) };
    }
  })();
  if (input.kind === 'date' || input.kind === 'time')
    for (const key of ['min', 'max'] as const)
      if (input[key] !== undefined && momentOf(input.kind, input[key]) === undefined)
        refuse(`has a ${key} that is not a ${kind}.`, kind === 'date' ? 'Write it as "2027-01-31".' : 'Write it as "18:30".');
  const problem = input.value === undefined ? undefined : readGiven(input, input.value).problem;
  if (problem) refuse('starts with a value it does not allow.', problem);
  return input;
}

const written = (kind: 'date' | 'time') => (kind === 'date' ? /^(\d{4})-(\d\d)-(\d\d)$/ : /^(\d\d):(\d\d)$/);
function momentOf(kind: 'date' | 'time', text: string): number | undefined {
  const [, first, second, third] = (written(kind).exec(text) ?? []).map(Number);
  if (first === undefined || second === undefined) return undefined;
  if (kind === 'time') return first < 24 && second < 60 ? new Date(2000, 0, 1, first, second).getTime() : undefined;
  const day = new Date(first, second - 1, third);
  return day.getFullYear() === first && day.getMonth() === second - 1 && day.getDate() === third ? day.getTime() : undefined;
}

export function readGiven(input: ViewInput, given: Given | undefined): { value?: WidgetValue; problem?: string } {
  switch (input.kind) {
    case 'switch':
      return typeof given === 'boolean' ? { value: given } : { problem: 'Choose yes or no.' };
    case 'choice':
      return input.options.some((option) => option === given) ? { value: given as string | number } : { problem: 'Choose one of the options.' };
    case 'slider':
      return typeof given === 'number' && given >= input.min && given <= input.max
        ? { value: given }
        : { problem: `Choose from ${input.min} to ${input.max}.` };
  }
  const text = String(given ?? '').trim();
  if (!text)
    return input.optional
      ? {}
      : { problem: input.kind === 'number' ? 'Enter a number.' : input.kind === 'text' ? 'Fill this in.' : `Choose a ${input.kind}.` };
  if (input.kind === 'text') return text.length <= input.length ? { value: text } : { problem: `Use at most ${input.length} characters.` };
  if (input.kind === 'number') {
    const { min, max, step } = input;
    const value = Number(text);
    if (!Number.isFinite(value) || Math.abs(value) > inputLimits.number) return { problem: 'Enter a number.' };
    if ((min !== undefined && value < min) || (max !== undefined && value > max))
      return {
        problem: min === undefined ? `Enter at most ${max}.` : max === undefined ? `Enter at least ${min}.` : `Enter a number from ${min} to ${max}.`,
      };
    const steps = step ? (value - (min ?? 0)) / step : 0;
    if (Math.abs(steps - Math.round(steps)) > 1e-6) return { problem: step === 1 ? 'Enter a whole number.' : `Enter a number in steps of ${step}.` };
    return { value };
  }
  const value = momentOf(input.kind, text);
  if (value === undefined) return { problem: `Choose a ${input.kind}.` };
  const { min, max } = input;
  const said = (limit: string) => momentText(input.kind as 'date', momentOf(input.kind as 'date', limit) ?? value);
  if (min !== undefined && text < min) return { problem: `Choose ${said(min)} or later.` };
  if (max !== undefined && text > max) return { problem: `Choose ${said(max)} or earlier.` };
  return { value };
}
const momentText = (kind: 'date' | 'time', at: number) =>
  kind === 'date'
    ? new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
    : new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

const exactly = (value: number) => value.toLocaleString(undefined, { useGrouping: false, maximumFractionDigits: 10 });
export function givenText(input: ViewInput, given: Given | undefined, format: FormatValue): string {
  const { value } = readGiven(input, given);
  if (value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value !== 'number') return String(value);
  if (input.kind === 'time') return format(value, 'time');
  if (input.kind === 'date') return momentText('date', value);
  const unit = 'unit' in input ? input.unit : undefined;
  return `${exactly(value)}${unit ? (/^[%°]/.test(unit) ? unit : ` ${unit}`) : ''}`;
}

type Names = { values: Record<string, ValueType>; lists: Record<string, Record<string, ValueType>> };
const inputTypes: Record<ViewInput['kind'], ValueType> = {
  slider: 'number',
  number: 'number',
  switch: 'flag',
  choice: 'text',
  text: 'text',
  date: 'date',
  time: 'time',
};
export function readInputs(source: unknown, types: Names, lists: Record<string, WidgetRow[]>): Record<string, ViewInput> {
  if (!isRecord(source))
    throw new Refused('"inputs" is not an object.', 'Write { "people": { "kind": "slider", "label": "People", "min": 1, "max": 12 } }.');
  const entries = Object.entries(source);
  if (entries.length > inputLimits.inputs) throw new Refused(`"inputs" has more than ${inputLimits.inputs} entries.`, 'Ask for less at once.');
  const labels = new Set<string>();
  return Object.fromEntries(
    entries.map(([name, one]) => {
      const key = freeName(name, types);
      const input = readInput(name, one, lists);
      if (labels.has(input.label)) throw new Refused(`Two inputs are called "${input.label}".`, 'Give each a label of its own.');
      labels.add(input.label);
      types.values[key] = input.kind === 'choice' && typeof input.options[0] === 'number' ? 'number' : inputTypes[input.kind];
      if (input.kind === 'choice' && input.list)
        for (const [field, type] of Object.entries(types.lists[input.list] ?? {})) types.values[`${key}.${field}`] = type;
      return [name, input];
    }),
  );
}
function freeName(name: string, types: Names) {
  if (!isName(name)) throw new Refused(`"${name}" cannot be a name.`, 'Use letters, digits, - and _, for example "people".');
  const key = ownPrefix + name;
  if (Object.hasOwn(types.values, key) || Object.hasOwn(types.lists, key))
    throw new Refused(`"${name}" is there twice.`, 'Give each a name of its own.');
  return key;
}

const counted: readonly ValueType[] = ['number', 'percent', 'bytes', 'rate', 'duration', 'temperature'];
type Sort = 'number' | 'text' | 'flag' | 'date' | 'time';
const sortOf = (type: ValueType): Sort | undefined =>
  counted.includes(type)
    ? 'number'
    : type === 'flag' || type === 'date'
      ? type
      : type === 'time' || type === 'hour'
        ? 'time'
        : type === 'series'
          ? undefined
          : 'text';
type Read = { formula: Formula; type: ValueType };
const levels: readonly (readonly Operation[])[] = [['or'], ['and'], ['=', '!=', '<', '<=', '>', '>=', 'has'], ['+', '-'], ['*', '/']];
export const formulaHelp =
  "It knows + - * / ( ) = != < <= > >= and, or, not, has, round, min, max, days(from, to), sum(list.field), count(list) and 'text'.";

function parse(name: string, source: string, find: (name: string) => Read | undefined, lists: Names['lists']): Read {
  const refuse = (message: string, fix = formulaHelp): never => {
    throw new Refused(`The calculation of "${name}" ${message}`, fix);
  };
  if (source.length > inputLimits.formula) refuse(`is longer than ${inputLimits.formula} characters.`, 'Split it into two.');
  const token = /\s*(?:(\d+(?:\.\d+)?(?:e\d{1,2})?)|'([^']*)'|"([^"]*)"|([a-z]\w*(?:[.-]\w+)*)|(<=|>=|!=|==?|[-+*/()<>,]))/iy;
  const tokens: { number?: number; text?: string; word?: string; sign?: string }[] = [];
  while (source.slice(token.lastIndex).trim()) {
    const from = token.lastIndex;
    const [, number, single, double, word, sign] = token.exec(source) ?? refuse(`is not clear at "${source.slice(from).trim().slice(0, 20)}".`);
    tokens.push(
      number ? { number: Number(number) } : word ? { word } : sign ? { sign: sign === '==' ? '=' : sign } : { text: single ?? double ?? '' },
    );
  }
  let at = 0;
  const said = () => {
    const next = tokens[at];
    return next?.sign ?? next?.word;
  };
  const take = (sign: string) => said() === sign && ++at > 0;
  const expect = (sign: string) => take(sign) || refuse(`has no "${sign}" where one is needed.`);
  const numeric = (read: Read, sign: string): Read => {
    if (!['number', 'flag'].includes(sortOf(read.type) ?? ''))
      refuse(`uses "${sign}" with something that is not a number.`, 'Use numbers, or yes and no as 1 and 0.');
    return read;
  };
  /** Bytes stay bytes when they are added or multiplied. Bytes in bytes are a plain number. */
  const typeOf = (sign: Operation, parts: Read[]): ValueType => {
    const special = [...new Set(parts.map(({ type }) => type).filter((type) => type !== 'number' && type !== 'flag'))];
    const divides = sign === '/' && !['number', 'flag'].includes(parts[1]?.type ?? '');
    return special.length === 1 && !divides ? (special[0] ?? 'number') : 'number';
  };
  const join = (sign: Operation, left: Read, right: Read): Read => {
    const both = [left, right];
    if (sign === 'and' || sign === 'or') {
      if (both.some(({ type }) => type !== 'flag')) refuse(`joins something with "${sign}" that is not a comparison.`);
      return { type: 'flag', formula: { do: sign, with: both.map(({ formula }) => formula) } };
    }
    if (['+', '-', '*', '/'].includes(sign)) {
      for (const one of both) numeric(one, sign);
      return { type: typeOf(sign, both), formula: { do: sign, with: both.map(({ formula }) => formula) } };
    }
    const [first, second] = both.map(({ type }) => sortOf(type));
    if (sign === 'has' ? first !== 'text' || second !== 'text' : first !== second || !first)
      refuse(`compares two different things with "${sign}".`, 'Compare numbers with numbers and text with text.');
    if ((first === 'text' || first === 'flag') && !['=', '!=', 'has'].includes(sign))
      refuse(`cannot put text in an order with "${sign}".`, 'Use = or != or has.');
    const wrap = ({ formula }: Read): Formula =>
      first === 'date' ? { do: 'day', with: [formula] } : first === 'time' ? { do: 'clock', with: [formula] } : formula;
    return { type: 'flag', formula: { do: sign, with: both.map(wrap) } };
  };
  const call = (word: string): Read => {
    const list = tokens[at]?.word;
    const [items = '', field, ...rest] = list?.split('.') ?? [];
    const fields = Object.hasOwn(lists, ownPrefix + items) && !rest.length ? lists[ownPrefix + items] : undefined;
    if (fields && (word === 'count' ? field === undefined : field !== undefined && word !== 'round' && word !== 'days')) {
      at += 1;
      expect(')');
      const type = field === undefined ? 'number' : Object.hasOwn(fields, field) ? fields[field] : undefined;
      if (!type || !counted.includes(type))
        return refuse(`uses "${list}", which is not a number.`, `"${items}" has ${Object.keys(fields).join(', ')}.`);
      return { type, formula: { all: word as 'sum', list: ownPrefix + items, ...(field !== undefined && { field }) } };
    }
    if (word === 'sum' || word === 'count')
      return refuse(`needs a list in ${word}().`, `Write for example ${word}(${word === 'sum' ? 'apps.used' : 'apps'}).`);
    const parts = [level(0)];
    while (take(',')) parts.push(level(0));
    expect(')');
    if (word === 'days') {
      if (parts.length !== 2 || parts.some(({ type }) => type !== 'date')) refuse('needs two dates in days().', 'Write days(from, to).');
      return { type: 'number', formula: { do: 'days', with: parts.map(({ formula }) => ({ do: 'day', with: [formula] })) } };
    }
    if (word === 'round' ? parts.length > 2 : parts.length < 2) refuse(`gives ${word}() the wrong number of values.`);
    for (const one of parts) numeric(one, word);
    return {
      type: typeOf('max', word === 'round' ? parts.slice(0, 1) : parts),
      formula: { do: word as 'round', with: parts.map(({ formula }) => formula) },
    };
  };
  const single = (): Read => {
    const next = tokens[at++];
    if (!next) return refuse('ends too early.');
    if (next.number !== undefined) return { type: 'number', formula: { is: next.number } };
    if (next.text !== undefined) return { type: 'text', formula: { is: next.text } };
    if (next.sign === '-') {
      const { type, formula } = numeric(single(), '-');
      return { type, formula: { do: '-', with: [{ is: 0 }, formula] } };
    }
    if (next.sign === '(') {
      const inside = level(0);
      expect(')');
      return inside;
    }
    const { word = '' } = next;
    if (word === 'not') {
      const inside = level(2);
      if (inside.type !== 'flag') refuse('uses not without a comparison.');
      return { type: 'flag', formula: { do: 'not', with: [inside.formula] } };
    }
    if (['round', 'min', 'max', 'days', 'sum', 'count'].includes(word) && take('(')) return call(word);
    if (!word) return refuse(`has a "${next.sign}" where a value is needed.`);
    const found = find(word);
    if (!found)
      return refuse(
        `uses "${word}", which is not known there.`,
        word.includes('-') ? 'Write a space on both sides of a minus.' : 'Name an input, a value of "data", or a calculation above it.',
      );
    if (!sortOf(found.type)) return refuse(`uses "${word}", which is a row of numbers.`, 'Send a list with a field for the number.');
    return found;
  };
  const level = (depth: number): Read => {
    const signs = levels[depth];
    if (!signs) return single();
    let left = level(depth + 1);
    for (let sign = signs.find((one) => one === said()); sign; sign = signs.find((one) => one === said())) {
      at += 1;
      left = join(sign, left, level(depth + 1));
    }
    return left;
  };
  const read = level(0);
  if (at < tokens.length) refuse(`is not clear at "${said() ?? tokens[at]?.number ?? tokens[at]?.text}".`);
  return read;
}

export function readFormulas(
  source: unknown,
  types: Names,
  written: Record<string, string>,
  live: (name: string) => ValueType | undefined,
): { formulas: ViewFormula[]; uses: string[] } {
  if (!isRecord(source)) throw new Refused('"computed" is not an object.', 'Write { "total": "people * price" }.');
  const entries = Object.entries(source);
  if (entries.length > inputLimits.formulas) throw new Refused(`"computed" has more than ${inputLimits.formulas} entries.`, 'Work out less at once.');
  const uses = new Set<string>();
  const formulas = entries.map(([name, text]): ViewFormula => {
    if (typeof text !== 'string' || !text.trim()) throw new Refused(`The calculation of "${name}" is not text.`, formulaHelp);
    const [items = '', field, ...rest] = name.split('.');
    const list = ownPrefix + items;
    const fields = !rest.length && Object.hasOwn(types.lists, list) ? types.lists[list] : undefined;
    if (field !== undefined && (!fields || !isName(field) || Object.hasOwn(fields, field)))
      throw new Refused(`"${name}" cannot be worked out.`, 'Name a list of "data" and a new field, for example "apps.share".');
    const key = fields ? undefined : freeName(name, types);
    const read = parse(
      name,
      text,
      (word) => {
        const type = fields && Object.hasOwn(fields, word) ? fields[word] : undefined;
        if (type) return { type, formula: { field: word } };
        const known = Object.hasOwn(types.values, ownPrefix + word) ? types.values[ownPrefix + word] : undefined;
        if (known) return { type: known, formula: { value: ownPrefix + word } };
        const served = live(word);
        if (served) uses.add(word);
        return served && { type: served, formula: { value: word } };
      },
      types.lists,
    );
    const { formula } = read;
    if (fields && field === undefined) {
      if (read.type !== 'flag')
        throw new Refused(`"${name}" says which entries stay, so it has to be a comparison.`, `Write for example { "${name}": "used > 10" }.`);
      return { list, formula };
    }
    const wanted = Object.hasOwn(written, name) ? written[name] : undefined;
    if (wanted !== undefined && !(sortOf(read.type) === 'number' && (counted as readonly string[]).includes(wanted)))
      throw new Refused(`"${name}" cannot be shown as ${wanted}.`, `A calculated number can be ${counted.join(', ')}.`);
    const type = (wanted as ValueType | undefined) ?? read.type;
    if (fields && field !== undefined) {
      fields[field] = type;
      return { name: field, list, formula };
    }
    types.values[key as string] = type;
    return { name: key as string, formula };
  });
  return { formulas, uses: [...uses] };
}

type Known = { values: Record<string, WidgetValue>; lists: Record<string, WidgetRow[]>; row?: WidgetRow };
type Result = string | number | boolean | undefined;
const single = (value: WidgetValue | undefined): Result => (Array.isArray(value) ? undefined : value);
const truth = (value: Result) => (typeof value === 'boolean' ? Number(value) : value);
const plain = (value: Result) => String(value).trim().toLocaleLowerCase();
/** Whatever cannot be worked out is not known, and so is everything made from it. */
function work(formula: Formula, known: Known): Result {
  if ('is' in formula) return formula.is;
  if ('value' in formula) return single(Object.hasOwn(known.values, formula.value) ? known.values[formula.value] : undefined);
  if ('field' in formula && !('all' in formula))
    return single(known.row && Object.hasOwn(known.row, formula.field) ? known.row[formula.field] : undefined);
  if ('all' in formula) {
    const rows = known.lists[formula.list] ?? [];
    if (formula.all === 'count') return rows.length;
    const numbers = rows.map((row) => row[formula.field ?? '']).filter((value) => typeof value === 'number');
    if (formula.all === 'sum') return numbers.reduce((sum, value) => sum + value, 0);
    return numbers.length ? Math[formula.all](...numbers) : undefined;
  }
  const parts = formula.with.map((one) => work(one, known));
  if (parts.some((part) => part === undefined)) return undefined;
  const [left, right] = parts;
  const [a, b] = parts.map((part) => Number(truth(part))) as [number, number];
  const number = (value: number) => (Number.isFinite(value) ? value : undefined);
  switch (formula.do) {
    case '+':
      return number(a + b);
    case '-':
      return number(a - b);
    case '*':
      return number(a * b);
    case '/':
      return number(a / b);
    case '=':
      return left === right;
    case '!=':
      return left !== right;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '>':
      return a > b;
    case '>=':
      return a >= b;
    case 'has':
      return plain(left).includes(plain(right));
    case 'and':
      return left === true && right === true;
    case 'or':
      return left === true || right === true;
    case 'not':
      return left !== true;
    case 'round': {
      const by = 10 ** (parts.length > 1 ? b : 0);
      return number(Math.round(a * by) / by);
    }
    case 'min':
    case 'max':
      return Math[formula.do](...parts.map((part) => Number(truth(part))));
    case 'days':
      return b - a;
    case 'day': {
      const day = new Date(a);
      return Date.UTC(day.getFullYear(), day.getMonth(), day.getDate()) / 86_400_000;
    }
    case 'clock': {
      const time = new Date(a);
      return time.getHours() * 60 + time.getMinutes();
    }
  }
}

export type Followed = { inputs?: Record<string, ViewInput>; formulas?: ViewFormula[]; lists: Record<string, WidgetRow[]> };
export function followInputs(
  { inputs = {}, formulas = [], lists: own }: Followed,
  given: Record<string, Given>,
  around: Record<string, WidgetValue>,
): Omit<Known, 'row'> {
  const values = { ...around };
  const lists = { ...own };
  for (const [name, input] of Object.entries(inputs)) {
    const { value } = readGiven(input, given[name] ?? input.value);
    if (value === undefined) continue;
    values[ownPrefix + name] = value;
    if (input.kind !== 'choice' || !input.list) continue;
    for (const [field, found] of Object.entries(own[input.list]?.find(({ title }) => title === value) ?? {}))
      values[`${ownPrefix + name}.${field}`] = found;
  }
  for (const { name, list, formula } of formulas) {
    if (!list) {
      const value = work(formula, { values, lists });
      if (name && value !== undefined) values[name] = value;
      continue;
    }
    const rows = lists[list] ?? [];
    const results = rows.map((row) => work(formula, { values, lists, row }));
    lists[list] = name
      ? rows.map((row, at) => (results[at] === undefined ? row : { ...row, [name]: results[at] }))
      : rows.filter((_row, at) => results[at] !== false);
  }
  return { values, lists };
}
