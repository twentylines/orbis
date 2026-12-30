import type { PartName, StateName, ValueType } from './theme/registry.js';
import type { Block, PlainTag, TableColumn, TemplateNode, Text, Tone, Writing } from './theme/template.js';
import type { AttentionLevel, AttentionRule } from './theme/widget-names.js';
import { ownPrefix } from './theme/basics.js';
import type { SourcePick } from './theme/widget-source.js';
import type { WidgetRow, WidgetValue } from './widgets.js';

/** What a template can name right now. A value that is not known is missing here. */
export type TemplateScope = {
  values: Record<string, WidgetValue>;
  lists: Record<string, WidgetRow[]>;
  types: TemplateTypes;
  /** Which entry of a list is now. Without it this is the moment of drawing. */
  now?: number;
  /** What somebody chose on this page. */
  page?: PageState;
  /** How often the live values were read. */
  readings?: number;
};
export type Sorting = { field: string; down: boolean };
export type PageState = {
  tabs?: Record<number, number>;
  /** The id of the chosen entry of a list. */
  chosen?: Record<string, string>;
  /** Every chosen entry of a list that takes several, the one above among them. */
  several?: Record<string, readonly string[]>;
  sorted?: Record<string, Sorting>;
  found?: Record<string, { text?: string; category?: string }>;
  /** Modules this page does not have now. A tab that holds nothing else is left out. */
  absent?: ReadonlySet<string>;
};
export type TemplateTypes = { values: Record<string, ValueType>; lists: Record<string, Record<string, ValueType>> };
export type FormatValue = (value: WidgetValue, type: ValueType, as?: Writing) => string;

/** `waits` stands in a place for a chosen entry while there is none. */
export type ViewAction = { action: string; target?: string; waits?: true };
export type ChartEntry = {
  /** Both from 0 to 100, from the bottom. */
  value: number;
  from: number;
  text: string;
  tone?: Tone;
  marked?: true;
};
/** A block with everything worked out: numbers from 0 to 100 and words. */
export type DrawnBlock = {
  kind?: StateName;
  /** The name of an icon of Orbis, "mark:" with a provider, or "app:" with the app whose logo it is. */
  icon?: string;
  tint?: string;
  tone?: Tone;
  off?: true;
  checked?: boolean;
  label?: string;
  detail?: string;
  number?: string;
  unit?: string;
  /** What a screen reader says for a drawing. */
  text?: string;
  entries?: ChartEntry[];
  /** Below a chart from its left to its right edge, or one per bar. */
  labels?: string[];
  each?: true;
  /** Where zero lies in a chart. */
  from?: number;
  /** Entries that did not fit. */
  more?: number;
  /** Pixels between two readings, and how many there were. */
  step?: number;
  moved?: number;
};
/** A template with its values filled in. Conditions and lists are gone, so whoever draws it needs no rules of its own. */
export type ViewNode = { key: string } & (
  | { type: 'text'; text: string }
  | { type: 'element'; tag: PlainTag; classes: string[]; children: ViewNode[]; image?: { src: string; alt: string }; percent?: number | null }
  | {
      type: 'part';
      name: PartName;
      classes: string[];
      children: ViewNode[];
      press?: ViewAction;
      percent?: number | null;
      row?: WidgetRow;
      block?: DrawnBlock;
      of?: string;
      by?: 'category' | 'sort' | 'server';
      folds?: string;
      choice?: Choice;
    }
  | { type: 'choices'; items: string; classes: string[]; children: ViewNode[] }
  | {
      type: 'tabs';
      id: number;
      side?: true;
      classes: string[];
      tabs: { label: string; icon?: string; categories?: string[]; absent?: true }[];
      open: number;
      children: ViewNode[];
    }
  | {
      type: 'table';
      items: string;
      classes: string[];
      columns: { field: string; label: string; number: boolean }[];
      sort?: Sorting;
      selects: boolean;
      action?: string;
      rows: { choice: Choice; row: WidgetRow; cells: { text: string; icon?: string }[] }[];
    }
  | { type: 'scene'; seconds?: number; classes: string[]; children: ViewNode[] }
  | Extract<TemplateNode, { type: 'module' | 'slot' | 'input' }>
);
/** One entry of a list somebody can choose from. */
export type Choice = { items: string; id: string; chosen: boolean };

export const missingValue = '–';

const own = <Value>(record: Record<string, Value> | undefined, name: string) => (record && Object.hasOwn(record, name) ? record[name] : undefined);

type Row = { values: WidgetRow; types: Record<string, ValueType> };
/** Finds and writes values as they stand at one place, which can be inside an entry of a list. */
function reader(scope: TemplateScope, format: FormatValue, row?: Row, count = (list: string) => own(scope.lists, list)?.length) {
  const find = (name: string) =>
    own(row?.values, name) ?? (own(row?.types, name) ? undefined : (own(scope.values, name) ?? (own(scope.lists, name) && count(name))));
  const kindOf = (name: string) => own(row?.types, name) ?? own(scope.types.values, name) ?? (own(scope.types.lists, name) ? 'number' : 'text');
  const write = (text: Text) =>
    text
      .map((piece) => {
        if (typeof piece === 'string') return piece;
        const value = find(piece.value);
        return value === undefined ? missingValue : format(value, kindOf(piece.value), piece.as);
      })
      .join('');
  return { find, write, kindOf };
}
type Reader = ReturnType<typeof reader>;
const rowsOf = (scope: TemplateScope, name: string): Row[] =>
  (own(scope.lists, name) ?? []).map((values) => ({ values, types: own(scope.types.lists, name) ?? {} }));

const numeric: readonly ValueType[] = ['number', 'percent', 'bytes', 'rate', 'duration', 'temperature'];
const plainWord = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase();
const idOf = ({ values }: Row, at: number) => (typeof values.id === 'string' ? values.id : String(at));
function compare(left: WidgetValue | undefined, right: WidgetValue | undefined, down: boolean) {
  if (left === undefined || right === undefined) return Number(left === undefined) - Number(right === undefined);
  const order =
    typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right), undefined, { numeric: true });
  return down ? -order : order;
}

/** The entries of the lists of a page as somebody searched, sorted and chose them. */
function pageLists(nodes: readonly TemplateNode[], scope: TemplateScope) {
  const { chosen = {}, several = {}, sorted = {}, found = {} } = scope.page ?? {};
  const first: Record<string, Sorting> = {};
  const atOnce = new Set<string>();
  const walk = (list: readonly TemplateNode[]) => {
    for (const node of list) {
      if (node.type === 'table' && node.sort) first[node.items] ??= { field: node.sort, down: Boolean(node.down) };
      if ((node.type === 'table' || node.type === 'repeat') && node.selects === 'first') atOnce.add(node.items);
      if ('children' in node) walk(node.children);
    }
  };
  walk(nodes);
  const known = new Map<string, Row[]>();
  const sortOf = (name: string) => own(sorted, name) ?? own(first, name);
  const rows = (name: string): Row[] => {
    const before = known.get(name);
    if (before) return before;
    const { text = '', category } = own(found, name) ?? {};
    const words = plainWord(text).split(/\s+/).filter(Boolean);
    const sort = sortOf(name);
    let list = rowsOf(scope, name).filter(({ values }) => {
      if (category && !String(values.categoryId).split(' ').includes(category)) return false;
      const all = plainWord([values.title, values.detail, values.category].filter((entry) => typeof entry === 'string').join(' '));
      return words.every((word) => all.includes(word));
    });
    if (sort) list = [...list].sort((left, right) => compare(own(left.values, sort.field), own(right.values, sort.field), sort.down));
    known.set(name, list);
    return list;
  };
  /** Somebody's choice, as long as it is on the page. */
  const pick = (name: string): string | undefined => {
    const list = rows(name);
    const wanted = [own(chosen, name), ...[...(own(several, name) ?? [])].reverse()].find((id) => list.some((row, at) => idOf(row, at) === id));
    if (wanted !== undefined) return wanted;
    return atOnce.has(name) && list[0] ? idOf(list[0], 0) : undefined;
  };
  const isChosen = (name: string, id: string, picked = pick(name)) => id === picked || Boolean(own(several, name)?.includes(id));
  return { rows, sortOf, pick, isChosen };
}

/** The tab of each row of tabs that is open now, without what the others hold, so that nothing is read for them. */
/** Whether there would be nothing in a tab but modules that are absent. */
function holdsNothing(nodes: readonly TemplateNode[], absent: ReadonlySet<string>): boolean {
  let modules = 0;
  const empty = (list: readonly TemplateNode[]): boolean =>
    list.every((node) => {
      if (node.type === 'text') return node.text.every((piece) => typeof piece === 'string' && !piece.trim());
      if (node.type === 'module') return absent.has(node.name) && ++modules > 0;
      return node.type === 'element' && node.tag !== 'img' && empty(node.children);
    });
  return empty(nodes) && modules > 0;
}
function tabsOf({ id, children }: Extract<TemplateNode, { type: 'tabs' }>, { tabs = {}, absent }: PageState = {}) {
  const empty = children.map((tab) => Boolean(absent?.size) && 'children' in tab && holdsNothing(tab.children, absent as ReadonlySet<string>));
  const wanted = Math.min(tabs[id] ?? 0, children.length - 1);
  return { empty, open: empty[wanted] ? Math.max(0, empty.indexOf(false)) : wanted };
}
export function openTabs(nodes: readonly TemplateNode[], page: PageState = {}): TemplateNode[] {
  return nodes.map((node) => {
    if (!('children' in node)) return node;
    if (node.type !== 'tabs') return { ...node, children: openTabs(node.children, page) };
    const { open } = tabsOf(node, page);
    return { ...node, children: node.children.map((tab, at) => (at === open || !('children' in tab) ? tab : { ...tab, children: [] })) };
  });
}

export function resolveTemplate(nodes: readonly TemplateNode[], scope: TemplateScope, format: FormatValue): ViewNode[] {
  const page = pageLists(nodes, scope);
  // What somebody searched for leaves less to count.
  const read = (row?: Row) => reader(scope, format, row, (list) => page.rows(list).length);
  const walk = (list: readonly TemplateNode[], row?: Row, prefix = '', choice?: Choice | 'waits'): ViewNode[] => {
    const { find, write } = read(row);
    const inside = (children: readonly TemplateNode[]) => walk(children, row, '', choice);
    return list.flatMap((node, index): ViewNode[] => {
      const key = prefix + index;
      switch (node.type) {
        case 'text':
          return [{ key, type: 'text', text: write(node.text) }];
        case 'element': {
          const shared = { key, type: 'element' as const, tag: node.tag, classes: node.classes ?? [] };
          if (node.tag !== 'img') {
            const amount = node.value && find(node.value);
            const percent = typeof amount === 'number' ? Math.min(100, Math.max(0, amount)) : null;
            return [{ ...shared, children: inside(node.children), ...(node.value && { percent }) }];
          }
          const field = /^\{(.+)\}$/.exec(node.src ?? '')?.[1];
          const src = field ? find(field) : node.src;
          return typeof src === 'string' && src ? [{ ...shared, children: [], image: { src, alt: write(node.alt ?? []) } }] : [];
        }
        case 'part': {
          if (node.block || blockParts.has(node.name)) return drawBlock(node, key, read(row), scope, format, inside, row, choice === 'waits');
          const amount = node.value === undefined ? undefined : find(node.value);
          const runs = amount === undefined && node.value?.endsWith('percent') && find(node.value.replace(/percent$/, 'busy')) === true;
          const press = pressOf(node, write, row, choice === 'waits');
          return [
            {
              key,
              type: 'part',
              name: node.name,
              classes: node.classes ?? [],
              children: inside(node.children),
              ...(typeof choice === 'object' && node.name === 'list.item' && { choice }),
              ...(node.of && { of: node.of }),
              ...(node.by && { by: node.by }),
              ...(node.folds && { folds: node.folds }),
              ...(press && { press }),
              ...(node.value !== undefined && !runs && { percent: typeof amount === 'number' ? Math.min(100, Math.max(0, amount)) : null }),
              ...(row && { row: row.values }),
            },
          ];
        }
        case 'repeat': {
          const { items, selects } = node;
          const picked = selects && page.pick(items);
          const entries = page
            .rows(items)
            .slice(0, node.limit)
            .flatMap((entry, position) => {
              if (!selects) return walk(node.children, entry, `${key}.${position}.`);
              const id = idOf(entry, position);
              const chosen = page.isChosen(items, id, picked);
              const marked = { types: { ...entry.types, selected: 'flag' as const }, values: { ...entry.values, selected: chosen } };
              return walk(node.children, marked, `${key}.${id}.`, { items, id, chosen });
            });
          if (selects) return [{ key, type: 'choices', items, classes: node.classes ?? [], children: entries }];
          return node.classes ? [{ key, type: 'element', tag: 'div', classes: node.classes, children: entries }] : entries;
        }
        case 'if': {
          const children = holds(node, find(node.data)) === node.not ? [] : walk(node.children, row, `${key}.`, choice);
          return node.classes && children.length ? [{ key, type: 'element', tag: 'div', classes: node.classes, children }] : children;
        }
        case 'tabs': {
          const tabs = node.children.filter((child) => child.type === 'tab');
          const { open, empty } = tabsOf(node, scope.page);
          return [
            {
              key,
              type: 'tabs',
              id: node.id,
              ...(node.side && { side: true as const }),
              classes: node.classes ?? [],
              tabs: tabs.map(({ label, icon, categories }, at) => ({
                label: write(label),
                ...(icon && { icon }),
                ...(categories && { categories }),
                ...(empty[at] && { absent: true as const }),
              })),
              open,
              children: walk(tabs[open]?.children ?? [], row, `${key}.${open}.`),
            },
          ];
        }
        case 'tab':
          return [];
        case 'table':
          return [drawTable(node, key, write)];
        case 'chosen': {
          const picked = page.pick(node.items);
          const entry = picked === undefined ? undefined : page.rows(node.items).find((row, at) => idOf(row, at) === picked);
          if (node.when === 'none' ? entry : !entry && node.when === 'some') return [];
          const types = own(scope.types.lists, node.items) ?? {};
          const children =
            node.when === 'none'
              ? inside(node.children)
              : walk(node.children, entry ?? { values: {}, types }, `${key}.`, entry ? undefined : 'waits');
          return node.classes ? [{ key, type: 'element', tag: 'div', classes: node.classes, children }] : children;
        }
        case 'scene':
          return [
            { key, type: 'scene', ...(node.seconds && { seconds: node.seconds }), classes: node.classes ?? [], children: inside(node.children) },
          ];
        default:
          return [{ ...node, key }];
      }
    });
  };
  const drawTable = (node: Extract<TemplateNode, { type: 'table' }>, key: string, write: (text: Text) => string): ViewNode => {
    const { items, columns, action } = node;
    const types = own(scope.types.lists, items) ?? {};
    const picked = node.selects && page.pick(items);
    const sort = page.sortOf(items);
    const cell = ({ field, icon, as }: TableColumn, { values }: Row) => {
      const [value, picture] = [own(values, field), icon ? own(values, icon) : undefined];
      return {
        text: value === undefined ? '' : format(value, own(types, field) ?? 'text', as),
        ...(typeof picture === 'string' && picture && { icon: picture }),
      };
    };
    return {
      key,
      type: 'table',
      items,
      classes: node.classes ?? [],
      columns: columns.map(({ field, label }) => ({ field, label: write(label), number: numeric.includes(own(types, field) ?? 'text') })),
      ...(sort && { sort }),
      selects: Boolean(node.selects),
      ...(action && { action }),
      rows: page.rows(items).map((row, at) => {
        const id = idOf(row, at);
        return {
          row: row.values,
          choice: { items, id, chosen: Boolean(node.selects) && page.isChosen(items, id, picked || undefined) },
          cells: columns.map((column) => cell(column, row)),
        };
      }),
    };
  };
  return walk(nodes);
}

type PartNode = Extract<TemplateNode, { type: 'part' }>;
function pressOf({ action, target }: PartNode, write: (text: Text) => string, row?: Row, waits = false): ViewAction | undefined {
  if (!action) return undefined;
  const to = target ? write(target) : typeof row?.values.id === 'string' ? row.values.id : undefined;
  return { action, ...(to ? { target: to } : waits && { waits: true as const }) };
}

const blockParts = new Set<PartName>(['widget.header', 'gauge', 'chart', 'value', 'icon', 'icons', 'clock', 'fact']);
const tones = ['success', 'warning', 'error'] as const;
const within = (number: number) => Math.min(100, Math.max(0, number));
const rounded = (number: number) => Math.round(number * 100) / 100;

function toneOf({ tone, tones: rules = [] }: Block, amount: WidgetValue | undefined, { find }: Pick<Reader, 'find'>): Tone | undefined {
  const written = typeof tone === 'object' ? find(tone.value) : tone;
  const holding = rules.filter(({ test, than }) => typeof amount === 'number' && (test === 'above' ? amount > than : amount < than));
  const found = [...holding.map((rule) => rule.tone), ...tones.filter((name) => name === written)];
  return tones.findLast((name) => found.includes(name));
}

/** "1.4 TB" as a large number with a small unit behind it. */
export function splitValue(value: WidgetValue, type: ValueType, format: FormatValue): { number: string; unit?: string } {
  if (type === 'duration' && typeof value === 'number' && value >= 3600 && value < 86_400)
    return { number: `${Math.floor(value / 3600)}:${String(Math.floor((value % 3600) / 60)).padStart(2, '0')}`, unit: 'h' };
  const text = format(value, type);
  const [, number, unit] = (typeof value === 'number' && /^([-−]?\d(?:[\d.,:\u00a0\u202f]*\d)?)\s*(\D.*)?$/.exec(text)) || [];
  return number ? { number, ...(unit && { unit }) } : { number: text };
}

function drawBlock(
  node: PartNode,
  key: string,
  reading: Reader,
  scope: TemplateScope,
  format: FormatValue,
  walk: (nodes: readonly TemplateNode[]) => ViewNode[],
  row?: Row,
  waits = false,
): ViewNode[] {
  const { find, write, kindOf } = reading;
  const block = node.block ?? {};
  const amount = node.value === undefined ? undefined : find(node.value);
  const picture = (entry: { value: string } | string | undefined) => {
    if (typeof entry !== 'object') return entry;
    const found = find(entry.value);
    return typeof found === 'string' && found ? (found.startsWith('mark:') ? found : `app:${found}`) : undefined;
  };
  const icon = picture(block.icon);
  const tint = picture(block.tint) ?? (icon?.startsWith('mark:') ? icon : undefined);
  const tone = toneOf(block, amount, reading);
  const label = block.label && !block.items ? write(block.label) : undefined;
  const press = pressOf(node, write, row, waits);
  const drawn: DrawnBlock = {
    ...(block.kind && { kind: block.kind }),
    ...(icon && { icon }),
    ...(tint && { tint }),
    ...(tone && { tone }),
    ...(block.off && find(block.off.value) === true && { off: true as const }),
    ...(block.checked && { checked: find(block.checked.value) === true }),
    ...(label && { label }),
    ...(block.detail && { detail: write(block.detail) }),
  };
  const part = (more: Partial<Extract<ViewNode, { type: 'part' }>> = {}): ViewNode[] => [
    {
      key,
      type: 'part',
      name: node.name,
      classes: node.classes ?? [],
      children: walk(node.children),
      ...(press && { press }),
      ...(row && { row: row.values }),
      block: drawn,
      ...more,
    },
  ];
  switch (node.name) {
    case 'icon':
      return icon ? part() : [];
    case 'value': {
      if (node.value === undefined) return part();
      const { number, unit } = amount === undefined ? { number: missingValue } : splitValue(amount, kindOf(node.value), format);
      const written = block.unit ? write(block.unit) : unit;
      return part({ block: { ...drawn, number, ...(written && { unit: written }) } });
    }
    case 'gauge': {
      const full = typeof block.full === 'object' ? find(block.full.value) : (block.full ?? 100);
      const known = typeof amount === 'number' && typeof full === 'number' && full > 0;
      const text = node.value === undefined || typeof amount !== 'number' ? 'Not known' : format(amount, kindOf(node.value));
      return part({ percent: known ? rounded(within((amount / full) * 100)) : null, block: { ...drawn, text } });
    }
    case 'chart':
      return part({ block: { ...drawn, ...chartOf(node, reading, scope, format) } });
    case 'icons': {
      const more = node.children.reduce(
        (sum, child) => sum + (child.type === 'repeat' && child.limit ? Math.max(0, rowsOf(scope, child.items).length - child.limit) : 0),
        0,
      );
      const [view] = part({ block: drawn });
      if (!more || view?.type !== 'part') return view ? [view] : [];
      // The last place says how many there are besides.
      return [{ ...view, children: view.children.slice(0, -1), block: { ...drawn, more: more + 1 } }];
    }
    default:
      return part();
  }
}

/** The next round number, so that a line uses its height and still stands for something. */
function roundAbove(number: number) {
  if (number <= 0) return 1;
  const step = 10 ** Math.floor(Math.log10(number));
  return step * ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((part) => part * step >= number) ?? 10);
}

function chartOf(
  node: PartNode,
  around: Reader,
  scope: TemplateScope,
  format: FormatValue,
): Pick<DrawnBlock, 'entries' | 'labels' | 'each' | 'text' | 'from' | 'step' | 'moved'> {
  const block = node.block ?? {};
  const bars = block.kind === 'bars';
  const series = !block.items && node.value ? around.find(node.value) : undefined;
  const rows = block.items ? rowsOf(scope, block.items) : [];
  const field = node.value ?? '';
  const type = own(rows[0]?.types, field) ?? 'number';
  const all = block.items
    ? rows.map((row) => ({ number: own(row.values, field), row }))
    : (Array.isArray(series) ? series : []).map((number) => ({ number, row: undefined }));
  const entries = all.filter((entry): entry is { number: number; row: Row | undefined } => typeof entry.number === 'number');
  const numbers = entries.map(({ number }) => number);
  const live = block.step ? { step: block.step, moved: scope.readings ?? 0 } : {};
  if (!numbers.length) return { entries: [], text: 'Nothing to show yet', ...live };
  const highest = Math.max(0, ...numbers);
  const bottom = Math.min(0, ...numbers);
  const full = typeof block.full === 'object' ? around.find(block.full.value) : block.full;
  const top = typeof full === 'number' && full > bottom ? full : bars ? highest || (bottom ? 0 : 1) : roundAbove(highest);
  const place = (number: number) => within(((number - bottom) / (top - bottom)) * 100);

  const names = entries.map(({ row }) => (row && block.label ? reader(scope, format, row).write(block.label) : ''));
  const lone = block.label?.length === 1 && typeof block.label[0] === 'object' ? block.label[0].value : undefined;
  const moments = Object.entries(rows[0]?.types ?? {}).flatMap(([name, kind]) => (kind === 'time' || kind === 'hour' ? [name] : []));
  const timed = moments.find((name) => name === lone) ?? moments[0];
  const times = timed ? entries.map(({ row }) => own(row?.values, timed)) : [];
  const marked = markedEntry(block, entries, times, scope);
  const text = (number: number) => format(number, type);
  const said = names.some(Boolean) && entries.length <= 60 ? entries.map(({ number }, at) => `${names[at]} ${text(number)}`).join(', ') : undefined;
  const summary = `${entries.length} values from ${text(Math.min(...numbers))} to ${text(Math.max(...numbers))}, ${marked === undefined ? 'last' : 'marked'} ${text(numbers[marked ?? numbers.length - 1] ?? 0)}`;

  const written = [block.first, block.middle, block.last].map((label) => (label ? around.write(label) : ''));
  const each = bars && entries.length <= 7 && names.every((name) => name && name.length <= 3);
  const ticks = lone && lone === timed ? timeTicks(times, bars, scope.values['widget.size'] === 'small') : undefined;
  const labels = written.some(Boolean)
    ? written.filter((label, at) => label || at !== 1)
    : each
      ? names
      : ticks && lone
        ? ticks.map((time) => format(time, rows[0]?.types[lone] ?? 'hour'))
        : names.some(Boolean)
          ? [names[0] ?? '', ...(names.length > 4 && names.length % 2 ? [names[(names.length - 1) / 2] ?? ''] : []), names.at(-1) ?? '']
          : undefined;
  return {
    entries: entries.map(({ number, row }, at) => {
      const tone = toneOf(block, number, row ? reader(scope, format, row) : around);
      const [low, high] = [place(Math.min(0, number)), place(Math.max(0, number))];
      return {
        value: rounded(bars ? high - low : place(number)),
        from: bars ? rounded(low) : 0,
        text: `${names[at] ? `${names[at]} ` : ''}${text(number)}`,
        ...(tone && { tone }),
        ...(marked === at && { marked: true as const }),
      };
    }),
    ...(labels && { labels }),
    ...(each && !written.some(Boolean) && { each: true as const }),
    ...(bottom && { from: rounded(place(0)) }),
    ...live,
    text: said ?? summary,
  };
}

function markedEntry(
  { marked }: Block,
  entries: { number: number; row: Row | undefined }[],
  times: (WidgetValue | undefined)[],
  { now = Date.now() }: TemplateScope,
): number | undefined {
  if (!marked) return undefined;
  const at = (found: number) => (found < 0 ? undefined : found);
  const numbers = entries.map(({ number }) => number);
  if (typeof marked === 'object') return at(entries.findIndex(({ row }) => own(row?.values, marked.value) === true));
  if (marked === 'first') return 0;
  if (marked === 'last') return numbers.length - 1;
  if (marked === 'lowest') return at(numbers.indexOf(Math.min(...numbers)));
  if (marked === 'highest') return at(numbers.indexOf(Math.max(...numbers)));
  return at(currentEntry(times, now));
}
/** The latest entry that has begun, unless the last one began so long ago that it is over too. */
export function currentEntry(times: readonly (WidgetValue | undefined)[], now: number): number {
  const numbers = times.map((time) => (typeof time === 'number' ? time : Number.NaN));
  const found = numbers.reduce((best, time, at) => (time <= now && !(time <= (numbers[best] ?? Number.NEGATIVE_INFINITY)) ? at : best), -1);
  const step = numbers.length > 1 ? Math.abs((numbers[1] ?? 0) - (numbers[0] ?? 0)) : Number.POSITIVE_INFINITY;
  return found >= 0 && now - (numbers[found] ?? 0) > Math.max(step, 60_000) * 1.5 ? -1 : found;
}

/** The values a widget takes out of a list, for this moment. */
export function pickedValues(picks: Record<string, SourcePick> | undefined, lists: TemplateScope['lists'], now: number): TemplateScope['values'] {
  return Object.fromEntries(
    Object.entries(picks ?? {}).flatMap(([name, { list, field, pick, by }]) => {
      const rows = own(lists, ownPrefix + list) ?? [];
      const numbers = rows.map((row) => own(row, by));
      const known = numbers.filter((number) => typeof number === 'number');
      const at =
        pick === 'first'
          ? 0
          : pick === 'last'
            ? rows.length - 1
            : pick === 'now'
              ? currentEntry(numbers, now)
              : numbers.indexOf(pick === 'lowest' ? Math.min(...known) : Math.max(...known));
      const value = own(rows[at], field);
      return value === undefined ? [] : [[ownPrefix + name, value]];
    }),
  );
}

/** Round moments from the left edge to the right one. Bars reach until the next one would begin. */
function timeTicks(times: readonly (WidgetValue | undefined)[], bars: boolean, narrow: boolean): number[] | undefined {
  const [first, second] = times;
  if (typeof first !== 'number' || typeof second !== 'number' || second <= first) return undefined;
  const step = second - first;
  if (times.some((time, at) => typeof time !== 'number' || Math.abs(time - first - at * step) > 1000)) return undefined;
  const steps = times.length - (bars ? 0 : 1);
  const pieces = (narrow ? [2, 3, 1] : [4, 3, 2, 1]).find((count) => steps % count === 0) ?? 1;
  return Array.from({ length: pieces + 1 }, (_, at) => first + (at * steps * step) / pieces);
}

/** Without a comparison it asks whether there is something to show. An unknown value and a flag that is off are nothing, zero is something. */
function holds({ test, than }: Pick<Extract<TemplateNode, { type: 'if' }>, 'test' | 'than'>, value: WidgetValue | undefined): boolean {
  if (test === 'exists') return value !== undefined && value !== '' && value !== false && !(Array.isArray(value) && !value.length);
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

/** A line never ends between a number and its unit. */
const tied = (text: string) => text.replaceAll(' ', '\u00a0');
const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
/** The number never gets a fourth digit: 1000 GB is 1 TB for whoever reads it. */
const size = (value: number) => {
  let step = 0;
  while (step < units.length - 1 && Math.round(value / 1024 ** step) >= 1000) step += 1;
  const amount = value / 1024 ** step;
  return tied(`${amount.toFixed(step > 0 && amount < 10 ? 1 : 0).replace(/\.0$/, '')} ${units[step]}`);
};
const duration = (seconds: number) => {
  const total = Math.max(0, Math.floor(seconds));
  const [days, hours, minutes] = [Math.floor(total / 86_400), Math.floor((total % 86_400) / 3600), Math.floor((total % 3600) / 60)];
  if (days) return tied(hours ? `${days} d ${hours} h` : `${days} d`);
  if (hours) return tied(minutes ? `${hours} h ${minutes} min` : `${hours} h`);
  return tied(minutes ? `${minutes} min` : `${total} s`);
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
  const whole = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const written = (value: number, as: Writing) => {
    const kilobytes = value / 1024;
    switch (as) {
      case 'kilobytes':
        return `${whole.format(kilobytes)} K`;
      case 'kilobytes-short':
        return `${Math.round(kilobytes)}K`;
      case 'kilobytes-number':
        return String(Math.round(kilobytes));
      case 'digits':
        return String(Math.round(value)).padStart(2, '0');
      case 'number':
        return whole.format(value);
      case 'clock': {
        const total = Math.max(0, Math.floor(value));
        const days = Math.floor(total / 86_400);
        const time = [Math.floor((total % 86_400) / 3600), Math.floor((total % 3600) / 60), total % 60]
          .map((part) => String(part).padStart(2, '0'))
          .join(':');
        return days ? `${days} ${days === 1 ? 'day' : 'days'} ${time}` : time;
      }
    }
  };
  return (value, type, as) => {
    if (as && typeof value === 'number') return written(value, as);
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
        return tied(`${Math.round(value)} °C`);
      case 'date':
        return date.format(value);
      case 'time':
        return time.format(value);
      case 'hour':
        return hour12 ? time.format(value).replace(/:00(?=\D)/, '') : time.format(value);
      default:
        return String(value);
    }
  };
}

function blockText({ name, block = {}, percent, press }: Extract<ViewNode, { type: 'part' }>, plain: boolean): string {
  const { kind, icon, tone, label, detail, number, unit, text, entries, labels, more } = block;
  const said = [label, detail].filter(Boolean).join(', ');
  const amount = percent === undefined ? '' : percent === null ? missingValue : `${Math.round(percent)}%`;
  const inBrackets = (...words: (string | false | undefined)[]) => `[${words.filter(Boolean).join(' ')}] `;
  if (plain) {
    if (name === 'widget.header') return detail ?? '';
    if (name === 'value') return [number, unit, said].filter(Boolean).join(' ');
    if (name === 'status' || name === 'button') return '';
    if (name === 'gauge') return '';
  }
  if (name === 'widget.header') return inBrackets('heading', icon) + (detail ? `(${detail}) ` : '');
  if (name === 'value') return `${inBrackets('large', tone)}${[number, unit].filter(Boolean).join(' ')} ${said} `;
  if (name === 'gauge' || name === 'progress') return inBrackets(kind ?? 'bar', amount, tone, icon, label);
  if (name === 'chart') return inBrackets(kind, entries?.length ? `chart: ${text}` : 'chart without values', labels && `| ${labels.join(' · ')}`);
  if (name === 'icon') return inBrackets('icon', icon, label, tone, block.off && 'off');
  if (name === 'icons') return inBrackets('icons', kind, more ? `and ${more} more` : '');
  if (name === 'clock') return inBrackets('clock', kind);
  if (name === 'status') return inBrackets('status', tone);
  if (name === 'fact') return `${label ?? ''}: `;
  return press ? inBrackets('button', icon, label) : '';
}

/** What a template says, line by line. An AI and a test can read a widget this way without a screen. */
export function viewText(nodes: readonly ViewNode[], plain = false): string {
  const lines: string[] = [''];
  const write = (list: readonly ViewNode[]) => {
    for (const node of list) {
      if (node.type === 'text') lines[lines.length - 1] += node.text;
      else if (node.type === 'module' || node.type === 'slot' || node.type === 'input') lines.push(`[${node.name}]`, '');
      else if (node.type === 'table')
        lines.push(
          node.columns.map(({ label }) => label).join(' | '),
          ...node.rows.map(({ cells }) => cells.map(({ text }) => text).join(' | ')),
          '',
        );
      else {
        const inline = node.type === 'element' && ['span', 'strong', 'small', 'img'].includes(node.tag);
        if (!inline) lines.push('');
        if (node.type === 'element' && node.image) lines[lines.length - 1] += node.image.alt ? `[${node.image.alt}]` : '';
        if (node.type === 'part') lines[lines.length - 1] += blockText(node, plain);
        if (node.type === 'tabs') lines.push(node.tabs.map(({ label }, at) => (at === node.open ? `[${label}]` : label)).join(' '), '');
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
