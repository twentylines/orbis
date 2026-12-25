import type { PartName, ValueType } from './theme/registry.js';
import type { PlainTag, TemplateNode, Text } from './theme/template.js';
import type { AttentionLevel, AttentionRule } from './theme/widget-names.js';
import type { WidgetRow, WidgetValue } from './widgets.js';

/** What a template can name right now. A value that is not known is missing here. */
export type TemplateScope = {
  values: Record<string, WidgetValue>;
  lists: Record<string, WidgetRow[]>;
  types: TemplateTypes;
};
export type TemplateTypes = { values: Record<string, ValueType>; lists: Record<string, Record<string, ValueType>> };
export type FormatValue = (value: WidgetValue, type: ValueType) => string;

export type ViewAction = { action: string; target?: string };
/** A template with its values filled in. Conditions and lists are gone, so whoever draws it needs no rules of its own. */
export type ViewNode = { key: string } & (
  | { type: 'text'; text: string }
  | { type: 'element'; tag: PlainTag; classes: string[]; children: ViewNode[]; image?: { src: string; alt: string } }
  | { type: 'part'; name: PartName; classes: string[]; children: ViewNode[]; press?: ViewAction; percent?: number | null; row?: WidgetRow }
  | { type: 'scene'; seconds?: number; classes: string[]; children: ViewNode[] }
  | Extract<TemplateNode, { type: 'module' | 'slot' }>
);

export const missingValue = '–';

const own = <Value>(record: Record<string, Value> | undefined, name: string) => (record && Object.hasOwn(record, name) ? record[name] : undefined);

type Row = { values: WidgetRow; types: Record<string, ValueType> };
/** Finds and writes values as they stand at one place, which can be inside an entry of a list. */
function reader(scope: TemplateScope, format: FormatValue, row?: Row) {
  const find = (name: string) => own(row?.values, name) ?? (own(row?.types, name) ? undefined : own(scope.values, name));
  const kindOf = (name: string) => own(row?.types, name) ?? own(scope.types.values, name) ?? 'text';
  const write = (text: Text) =>
    text
      .map((piece) => {
        if (typeof piece === 'string') return piece;
        const value = find(piece.value);
        return value === undefined ? missingValue : format(value, kindOf(piece.value));
      })
      .join('');
  return { find, write };
}
const rowsOf = (scope: TemplateScope, name: string): Row[] =>
  (own(scope.lists, name) ?? []).map((values) => ({ values, types: own(scope.types.lists, name) ?? {} }));

export function resolveTemplate(nodes: readonly TemplateNode[], scope: TemplateScope, format: FormatValue): ViewNode[] {
  const walk = (list: readonly TemplateNode[], row?: Row, prefix = ''): ViewNode[] => {
    const { find, write } = reader(scope, format, row);
    return list.flatMap((node, index): ViewNode[] => {
      const key = prefix + index;
      switch (node.type) {
        case 'text':
          return [{ key, type: 'text', text: write(node.text) }];
        case 'element': {
          const shared = { key, type: 'element' as const, tag: node.tag, classes: node.classes ?? [] };
          if (node.tag !== 'img') return [{ ...shared, children: walk(node.children, row) }];
          const field = /^\{(.+)\}$/.exec(node.src ?? '')?.[1];
          const src = field ? find(field) : node.src;
          return typeof src === 'string' && src ? [{ ...shared, children: [], image: { src, alt: write(node.alt ?? []) } }] : [];
        }
        case 'part': {
          const amount = node.value === undefined ? undefined : find(node.value);
          const target = node.target ? write(node.target) : typeof row?.values.id === 'string' ? row.values.id : undefined;
          return [
            {
              key,
              type: 'part',
              name: node.name,
              classes: node.classes ?? [],
              children: walk(node.children, row),
              ...(node.action && { press: { action: node.action, ...(target && { target }) } }),
              ...(node.value !== undefined && { percent: typeof amount === 'number' ? Math.min(100, Math.max(0, amount)) : null }),
              ...(row && { row: row.values }),
            },
          ];
        }
        case 'repeat': {
          const entries = rowsOf(scope, node.items).flatMap((entry, position) => walk(node.children, entry, `${key}.${position}.`));
          return node.classes ? [{ key, type: 'element', tag: 'div', classes: node.classes, children: entries }] : entries;
        }
        case 'if': {
          const children = holds(node, find(node.data)) === node.not ? [] : walk(node.children, row, `${key}.`);
          return node.classes && children.length ? [{ key, type: 'element', tag: 'div', classes: node.classes, children }] : children;
        }
        case 'scene':
          return [
            { key, type: 'scene', ...(node.seconds && { seconds: node.seconds }), classes: node.classes ?? [], children: walk(node.children, row) },
          ];
        default:
          return [{ ...node, key }];
      }
    });
  };
  return walk(nodes);
}

/** Without a comparison it asks whether there is something to show. An unknown value and a flag that is off are nothing, zero is something. */
function holds({ test, than }: Pick<Extract<TemplateNode, { type: 'if' }>, 'test' | 'than'>, value: WidgetValue | undefined): boolean {
  if (test === 'exists') return value !== undefined && value !== '' && value !== false;
  if (value === undefined) return false;
  if (test === 'is') return String(value) === (than ?? '');
  return typeof value === 'number' && (test === 'above' ? value > Number(than) : value < Number(than));
}

/** Whether a widget needs somebody, and why in a few words. */
export type Attention = { level: 'none' } | { level: AttentionLevel; text: string };
/** The first rule that holds decides. A value that is not known never raises an alarm, whatever the rule says about it. */
export function attentionOf(rules: readonly AttentionRule[], scope: TemplateScope, format: FormatValue): Attention {
  for (const rule of rules)
    for (const row of rule.items === undefined ? [undefined] : rowsOf(scope, rule.items)) {
      const { find, write } = reader(scope, format, row);
      const value = find(rule.data);
      if (value !== undefined && holds(rule, value) !== rule.not) return { level: rule.level, text: write(rule.text) };
    }
  return { level: 'none' };
}

const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
const size = (value: number) => {
  const step = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log2(Math.max(1, value)) / 10)));
  const amount = value / 1024 ** step;
  return `${amount.toFixed(step > 0 && amount < 10 ? 1 : 0)} ${units[step]}`;
};
const duration = (seconds: number) => {
  const total = Math.max(0, Math.floor(seconds));
  const [days, hours, minutes] = [Math.floor(total / 86_400), Math.floor((total % 86_400) / 3600), Math.floor((total % 3600) / 60)];
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  return minutes ? `${minutes}m` : `${total}s`;
};

const levelNames: Record<string, string> = { success: 'Good', warning: 'Warning', error: 'Problem' };

/** Values as a person reads them. `timeZone` and `hour12` come from the viewer. */
export function createFormat({ hour12, locale, timeZone }: { hour12: boolean; locale?: string; timeZone?: string }): FormatValue {
  const zone = timeZone ? { timeZone } : {};
  const time = new Intl.DateTimeFormat(locale, {
    hour: hour12 ? 'numeric' : '2-digit',
    minute: '2-digit',
    hourCycle: hour12 ? 'h12' : 'h23',
    ...zone,
  });
  const date = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', ...zone });
  const plain = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const short = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
  return (value, type) => {
    if (type === 'flag') return value ? 'Yes' : 'No';
    if (type === 'level') return own(levelNames, String(value)) ?? String(value);
    if (typeof value !== 'number') return String(value);
    switch (type) {
      case 'number':
        return Math.abs(value) >= 1_000_000 ? short.format(value) : plain.format(value);
      case 'percent':
        return `${Math.round(value)}%`;
      case 'bytes':
        return size(value);
      case 'rate':
        return `${size(value)}/s`;
      case 'duration':
        return duration(value);
      case 'temperature':
        return `${Math.round(value)} °C`;
      case 'date':
        return date.format(value);
      case 'time':
        return time.format(value);
      default:
        return String(value);
    }
  };
}

/** What a template says, line by line. An AI and a test can read a widget this way without a screen. */
export function viewText(nodes: readonly ViewNode[]): string {
  const lines: string[] = [''];
  const write = (list: readonly ViewNode[]) => {
    for (const node of list) {
      if (node.type === 'text') lines[lines.length - 1] += node.text;
      else if (node.type === 'module' || node.type === 'slot') lines.push(`[${node.name}]`, '');
      else {
        const inline = node.type === 'element' && ['span', 'strong', 'small', 'img'].includes(node.tag);
        if (!inline) lines.push('');
        if (node.type === 'element' && node.image) lines[lines.length - 1] += node.image.alt ? `[${node.image.alt}]` : '';
        if (node.type === 'part' && node.percent !== undefined)
          lines[lines.length - 1] += `[bar ${node.percent === null ? missingValue : `${Math.round(node.percent)}%`}]`;
        if (node.type === 'part' && node.press) lines[lines.length - 1] += '[button] ';
        write(node.children);
        if (inline) lines[lines.length - 1] += ' ';
        else lines.push('');
      }
    }
  };
  write(nodes);
  return lines
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}
