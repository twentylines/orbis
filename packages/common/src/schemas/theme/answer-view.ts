import type { TemplateTypes } from '../template-view.js';
import type { AnswerKind } from './answer-kinds.js';
import { widgetSources, type WidgetRow, type WidgetValue } from '../widgets.js';
import type { Message } from './messages.js';
import { data as knownData, lists as knownLists, type DataName, type ListName, type ValueType, type WidgetIcon, widgetIcons } from './registry.js';
import { checkTemplate, type TemplateNode } from './template.js';
import { isName, isRecord, readFormulas, readInputs, Refused, type ViewFormula, type ViewInput } from './view-inputs.js';
import { ownPrefix } from './basics.js';
import { sourceTypes } from './widget-source.js';

/** Checked blocks with the numbers of the assistant in them. `data` are the live values of this server they show besides. */
export type AnswerView = {
  /** A kind Orbis draws itself. A theme paints `nodes`, which say the same. */
  kind?: AnswerKind;
  icon?: WidgetIcon;
  nodes: TemplateNode[];
  types: TemplateTypes;
  data: (DataName | ListName)[];
  values: Record<string, WidgetValue>;
  lists: Record<string, WidgetRow[]>;
  inputs?: Record<string, ViewInput>;
  formulas?: ViewFormula[];
};
export type AnswerViewSource = {
  kind?: AnswerKind;
  icon?: string;
  template: string;
  data?: unknown;
  types?: Record<string, string>;
  inputs?: unknown;
  computed?: unknown;
};

export const answerViewLimits = { template: 32 * 1024, names: 60, rows: 100, series: 200, text: 2000, title: 80 } as const;
const numeric: readonly string[] = ['number', 'percent', 'bytes', 'rate', 'duration', 'temperature', 'date', 'time', 'hour'];

/** Never an address, so that nothing is loaded from elsewhere. */
const appId = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/i;

function read(value: unknown, name: string, wanted?: string): { type: ValueType; value: WidgetValue } | null {
  if (value === null || value === undefined) return null;
  if (/(?:^|\.)icon$/.test(name) && wanted === undefined) {
    if (typeof value === 'string' && (appId.test(value) || (widgetIcons as readonly string[]).includes(value))) return { type: 'image', value };
    throw new Refused(
      `"${name}" is not the id of an app or an icon.`,
      'Write the id of an app such as "jellyfin:runtipi", or an icon such as "disk".',
    );
  }
  if (wanted !== undefined && !(sourceTypes as readonly string[]).includes(wanted))
    throw new Refused(`"${wanted}" is not a type.`, `Use ${sourceTypes.join(', ')}.`);
  const typed = (type: ValueType, found: WidgetValue) => ({ type: (wanted as ValueType) ?? type, value: found });
  const isNumeric = wanted === undefined || numeric.includes(wanted);
  if (typeof value === 'number' && Number.isFinite(value) && isNumeric) return typed('number', value);
  if (typeof value === 'boolean' && (wanted === undefined || wanted === 'flag')) return typed('flag', value);
  if (typeof value === 'string') {
    if (value.length > answerViewLimits.text)
      throw new Refused(`"${name}" is longer than ${answerViewLimits.text} characters.`, 'Shorten it, or write it as text of the answer.');
    if (wanted === 'date' || wanted === 'time' || wanted === 'hour') {
      const at = Date.parse(value);
      if (Number.isFinite(at)) return typed(wanted, at);
    } else if (wanted === undefined || wanted === 'text' || wanted === 'level') return typed('text', value);
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'number' && Number.isFinite(entry)) && (wanted ?? 'series') === 'series') {
    if (value.length > answerViewLimits.series) throw new Refused(`"${name}" has more than ${answerViewLimits.series} numbers.`, 'Send fewer.');
    return typed('series', value);
  }
  throw new Refused(
    `"${name}" cannot be shown${wanted ? ` as ${wanted}` : ''}.`,
    'A value is text, a number, true or false, a list of numbers, or a list of objects with such values.',
  );
}

/** The types come from the values themselves. `types` only says more, for example that a number counts bytes. */
function readOwn(data: unknown, types: Record<string, string>) {
  const own: Pick<AnswerView, 'types' | 'values' | 'lists'> = { types: { values: {}, lists: {} }, values: {}, lists: {} };
  if (data === undefined) return own;
  if (!isRecord(data)) throw new Refused('"data" is not an object.', 'Write { "name": value }.');
  const entries = Object.entries(data);
  // A named type also declares a field that no entry has this time.
  const declared = (list: string): Record<string, ValueType> =>
    Object.fromEntries(
      Object.entries(types).flatMap(([path, type]) =>
        path.startsWith(`${list}.`) && (sourceTypes as readonly string[]).includes(type) ? [[path.slice(list.length + 1), type as ValueType]] : [],
      ),
    );
  if (entries.length > answerViewLimits.names) throw new Refused(`"data" has more than ${answerViewLimits.names} names.`, 'Put them into a list.');
  for (const [name, value] of entries) {
    if (!isName(name)) throw new Refused(`"${name}" cannot be a name.`, 'Use letters, digits, - and _, for example "price".');
    const key = ownPrefix + name;
    if (!Array.isArray(value) || !value.length || !value.every(isRecord)) {
      const found = Array.isArray(value) && !value.length ? null : read(value, name, types[name]);
      if (Array.isArray(value) && !value.length) {
        own.types.lists[key] = declared(name);
        own.lists[key] = [];
      } else {
        own.types.values[key] = found?.type ?? sourceTypes.find((type) => type === types[name]) ?? 'text';
        if (found) own.values[key] = found.value;
      }
      continue;
    }
    if (value.length > answerViewLimits.rows)
      throw new Refused(`"${name}" has more than ${answerViewLimits.rows} entries.`, 'Send the most important ones.');
    const fields = declared(name);
    own.lists[key] = value.map((row) => {
      const read_: WidgetRow = {};
      for (const [field, content] of Object.entries(row)) {
        if (!isName(field)) throw new Refused(`"${field}" cannot be a name.`, 'Use letters, digits, - and _, for example "price".');
        const found = read(content, `${name}.${field}`, types[`${name}.${field}`]);
        if (!found) continue;
        if (fields[field] !== undefined && fields[field] !== found.type)
          throw new Refused(`"${name}.${field}" is not of the same kind in every entry.`, 'Use only numbers or only text there.');
        fields[field] = found.type;
        read_[field] = found.value;
      }
      return read_;
    });
    own.types.lists[key] = fields;
  }
  return own;
}

const served = Object.values(widgetSources).flatMap(({ names }): (DataName | ListName)[] => [...names]);

/** Turns what an AI wrote into something that can be drawn, or says what to correct. */
export function readAnswerView({ kind, icon, template, data, types = {}, inputs: asked, computed }: AnswerViewSource): {
  view: AnswerView | null;
  messages: Message[];
} {
  const refuse = (message: string, fix: string) => ({
    view: null,
    messages: [{ level: 'error' as const, file: 'view', line: 1, column: 1, message, fix }],
  });
  if (template.length > answerViewLimits.template) return refuse('The template is too long.', 'Show less, or split it into two views.');
  if (icon !== undefined && !(widgetIcons as readonly string[]).includes(icon))
    return refuse(`There is no icon called "${icon}".`, `Icons are ${widgetIcons.join(', ')}.`);
  const isList = (name: string): name is ListName => Object.hasOwn(knownLists, name);
  const typeOf = (name: string): ValueType => (isList(name) ? 'number' : (knownData as Record<string, { type: ValueType }>)[name]?.type) ?? 'text';
  let own: ReturnType<typeof readOwn>;
  let inputs: Record<string, ViewInput> = {};
  let worked: ReturnType<typeof readFormulas> = { formulas: [], uses: [] };
  try {
    own = readOwn(data, types);
    if (asked !== undefined) inputs = readInputs(asked, own.types, own.lists);
    if (computed !== undefined)
      worked = readFormulas(computed, own.types, types, (name) => (served.some((one) => one === name) ? typeOf(name) : undefined));
  } catch (error) {
    if (error instanceof Refused) return refuse(error.message, error.fix);
    throw error;
  }
  const uses = served.filter((name) => new RegExp(`[{"]${name.replaceAll('.', '\\.')}(?=[}" ])`).test(template) || worked.uses.includes(name));
  const count = { type: 'number' as const };
  const values: Record<string, { type: ValueType }> = Object.fromEntries([
    ...uses.map((name) => [name, { type: typeOf(name) }] as const),
    ...Object.keys(own.types.lists).map((name) => [name, count] as const),
    ...Object.entries(own.types.values).map(([name, type]) => [name, { type }] as const),
    ['theme', { type: 'text' as const }] as const,
  ]);
  const lists: Record<string, { fields: Record<string, ValueType> }> = Object.fromEntries([
    ...uses.filter(isList).map((name) => [name, knownLists[name]] as const),
    ...Object.entries(own.types.lists).map(([name, fields]) => [name, { fields }] as const),
  ]);
  const { nodes, messages } = checkTemplate(template, 'widget', {
    file: 'view',
    assets: [],
    data: values,
    lists,
    replies: true,
    inputs: Object.keys(inputs),
  });
  if (messages.some(({ level }) => level === 'error')) return { view: null, messages };
  if (!nodes.length) return refuse('The template shows nothing.', 'Write the blocks it consists of.');
  return {
    messages,
    view: {
      ...(kind && { kind }),
      ...(icon === undefined ? {} : { icon: icon as WidgetIcon }),
      nodes,
      data: uses,
      values: own.values,
      lists: own.lists,
      ...(asked !== undefined && { inputs }),
      ...(worked.formulas.length && { formulas: worked.formulas }),
      types: {
        values: Object.fromEntries(Object.entries(values).map(([name, { type }]) => [name, type])),
        lists: Object.fromEntries(Object.entries(lists).map(([name, { fields }]) => [name, fields])),
      },
    },
  };
}
