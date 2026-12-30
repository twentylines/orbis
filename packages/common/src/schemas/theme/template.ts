import { assetPath, createReport, own, untilTooMany, type Message, type Place, type Report } from './messages.js';
import {
  actions,
  appActions,
  appLists,
  deskSizes,
  iconOrders,
  belongsTo,
  contractVersion,
  currentName,
  data as knownData,
  endings,
  filesOf,
  limits,
  lists as knownLists,
  modules,
  pages,
  partInfo,
  parts,
  sessionActions,
  shellLists,
  slots,
  suggest,
  targetLists,
  widgetSizes,
  widgetIcons,
  widgetTints,
  type ActionName,
  type ListName,
  type ModuleName,
  type PartName,
  type SlotName,
  type StateName,
  type TemplateName,
  valueInfo,
  type ValueType,
  type WidgetIcon,
  type WidgetSize,
  type WidgetTint,
} from './registry.js';
import { isPublicName, type Uses } from './uses.js';

export const plainTags = ['div', 'span', 'p', 'strong', 'small', 'h2', 'h3', 'ul', 'li', 'img'] as const;
export const moduleViews = ['card', 'list', 'icon', 'window'] as const;
export type PlainTag = (typeof plainTags)[number];
/** Another way to write a number: {memory.used as kilobytes}. */
export const writings = ['kilobytes', 'kilobytes-short', 'kilobytes-number', 'clock', 'digits', 'number'] as const;
export type Writing = (typeof writings)[number];
export type Text = (string | { value: string; as?: Writing })[];
export type TableColumn = { field: string; label: Text; icon?: string; as?: Writing };
type Common = { classes?: string[]; children: TemplateNode[] };
export const toneNames = ['success', 'warning', 'error'] as const;
export type Tone = (typeof toneNames)[number];
/** Something written down, or the {value} that holds it. */
type Known<Written> = Written | { value: string };
export const markedEntries = ['first', 'last', 'lowest', 'highest', 'now'] as const;
/** The logo of one app, by its id. */
export type AppIcon = `app:${string}`;
/** What a widget says about a block. How it looks is up to Orbis and the theme. */
export type Block = {
  kind?: StateName;
  icon?: Known<WidgetIcon | AppIcon>;
  tint?: Known<WidgetTint>;
  tone?: Known<Tone>;
  /** The most serious one that holds counts. */
  tones?: { tone: Tone; test: 'above' | 'below'; than: number }[];
  off?: { value: string };
  checked?: { value: string };
  /** The number that counts as full. */
  full?: Known<number>;
  /** The list a chart draws. Its value and label are fields of it. */
  items?: string;
  marked?: Known<(typeof markedEntries)[number]>;
  label?: Text;
  detail?: Text;
  unit?: Text;
  first?: Text;
  middle?: Text;
  last?: Text;
  /** Pixels a live line moves with every reading. */
  step?: number;
};
export type TemplateNode =
  | { type: 'text'; text: Text }
  | ({ type: 'element'; tag: PlainTag; src?: string; alt?: Text; value?: string } & Common)
  | ({
      type: 'part';
      name: PartName;
      action?: ActionName | 'reply' | 'send';
      target?: Text;
      value?: string;
      block?: Block;
      /** The list a search field or a box of choices works on, and what it chooses by. */
      of?: string;
      by?: (typeof choosers)[number];
      folds?: string;
    } & Common)
  | { type: 'module'; name: ModuleName | (string & {}); as?: (typeof moduleViews)[number]; size?: WidgetSize; classes?: string[] }
  | { type: 'slot'; name: SlotName; classes?: string[] }
  | { type: 'input'; name: string; classes?: string[] }
  | ({ type: 'repeat'; items: ListName | (string & {}); limit?: number; selects?: Selects } & Common)
  /** Shows one of its tabs. `id` tells it apart from others on the page. */
  | ({ type: 'tabs'; id: number; side?: true } & Common)
  | ({ type: 'tab'; label: Text; icon?: string; categories?: string[] } & Common)
  | ({
      type: 'table';
      items: ListName | (string & {});
      columns: TableColumn[];
      sort?: string;
      down?: true;
      selects?: Selects;
      action?: ActionName;
    } & Common)
  /** Its fields are those of the chosen entry. `always` stays without one, with its buttons greyed. */
  | ({ type: 'chosen'; items: ListName | (string & {}); when: 'some' | 'none' | 'always' } & Common)
  /** Scenes beside each other play in order. The last one stays until Orbis is ready. */
  | ({ type: 'scene'; seconds?: number } & Common)
  | ({ type: 'if'; data: string; test: 'exists' | 'is' | 'above' | 'below'; than?: string; not: boolean } & Common);

export type Selects = 'first' | 'none';
export const choosers = ['category', 'sort', 'server'] as const;

export type TemplateOptions = {
  file?: string;
  api?: number;
  assets?: Iterable<string>;
  /** What {values} and lists may be used. A widget adds the ones of its own source. */
  data?: Record<string, { type: ValueType }>;
  lists?: Record<string, { fields: Record<string, ValueType> }>;
  /** Buttons may answer the assistant. Only what it draws in a conversation has somebody to answer. */
  replies?: boolean;
  inputs?: readonly string[];
  /** "uses" of theme.json. What names something of a newer engine is left out. */
  uses?: Uses;
  /** The whole template is one of a newer engine. */
  absent?: true;
};
export type CheckedTemplate = { messages: Message[]; nodes: TemplateNode[]; classes: string[]; assets: string[]; modules: string[] };

type Attribute = Place & { name: string; value: string | null };
type Tag = Place & { name: string; attributes: Attribute[]; closed: boolean };
type Open = {
  tag: Tag;
  children: TemplateNode[];
  finish: (children: TemplateNode[], thinned: boolean) => TemplateNode | TemplateNode[] | null;
  control: boolean;
  /** An <if> that is already decided. Its children stand where it stood. */
  decided?: true;
  /** Of a newer engine, or inside something that is. */
  absent?: true;
  /** Something inside it was left out, because this engine does not have it. */
  thinned?: true;
  /** Without an action it does nothing unless this stands inside it. */
  opens?: PartName;
  /** Buttons may stand in it although it stands in one. */
  panel?: boolean;
  progress?: boolean;
  named?: boolean;
  /** The one reason a session template stands for here. */
  reason?: string;
  repeat?: string;
  selects?: boolean;
  /** Not a list, but one entry of it. */
  single?: boolean;
  tabs?: { count: number };
  columns?: TableColumn[];
  seconds?: number;
  nodes: number;
};

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  middot: '·',
  copy: '©',
  hellip: '…',
  ndash: '–',
  mdash: '—',
};
const allowedAttributes: Record<string, readonly string[]> = {
  img: ['src', 'alt', 'class'],
  part: ['name', 'class'],
  module: ['name', 'as', 'size', 'class'],
  slot: ['name', 'class'],
  input: ['name', 'class'],
  repeat: ['items', 'limit', 'selects', 'class'],
  tabs: ['side', 'class'],
  tab: ['label', 'icon', 'category', 'class'],
  table: ['items', 'sort', 'order', 'selects', 'action', 'class'],
  column: ['field', 'label', 'icon', 'as'],
  chosen: ['items', 'not', 'always', 'class'],
  scene: ['seconds', 'class'],
  if: ['data', 'is', 'above', 'below', 'not'],
};
/** What plain HTML would do something with. "uses" cannot excuse it. */
const refusedAttribute = /^(?:on.*|style|title|href|src.*)$/;
const known = [...plainTags, 'part', 'module', 'slot', 'repeat', 'scene', 'if', 'tabs', 'tab', 'table', 'column', 'chosen'];
const words = new Set<string>([
  ...writings,
  ...moduleViews,
  ...toneNames,
  ...markedEntries,
  ...choosers,
  ...Object.entries(allowedAttributes).flatMap(([tag, names]) => [tag, ...names]),
  ...Object.values(parts).flatMap(({ template }) => template?.attributes ?? []),
]);
/** Whether a theme can name this anywhere. */
export const isThemeName = (name: string, api: number) => words.has(name) || isPublicName(name, api);
/** Attributes that hold names of Orbis, some of them in braces. */
const naming = new Set([
  'name',
  'as',
  'size',
  'items',
  'field',
  'sort',
  'data',
  'uses',
  'category',
  'action',
  'by',
  'for',
  'kind',
  'tint',
  'tone',
  'off',
  'checked',
  'marked',
  'icon',
]);
const togglable: readonly PartName[] = ['page.side'];
const partAttributes = [...new Set(['kind', ...Object.values(parts).flatMap(({ template }) => template?.attributes ?? [])])];
const appIcon = /^app:[a-z0-9][\w.-]{0,99}:[a-z0-9][\w.-]{0,99}$/;
/** A widget from somewhere else. It never starts with the name of a page of Orbis. */
const isForeignModule = (name: string) =>
  /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/.test(name) && !(pages as readonly string[]).includes(name.split('.')[0] ?? '');
const amounts: readonly ValueType[] = ['percent', 'number', 'bytes', 'rate', 'duration', 'temperature'];
const moments: readonly ValueType[] = ['time', 'hour'];
const ticks: readonly ActionName[] = ['set-view', 'toggle-part', 'toggle-sounds'];
const openable = ['choices', 'pages', ...appLists, 'results', 'links'];
const replacements: Record<string, string> = {
  script: 'Templates cannot run code. Use {values} and <part name="button" action="...">.',
  style: 'Put the rules into the css file.',
  link: 'Orbis loads the css file by itself.',
  iframe: 'Remove it. Nothing can be embedded.',
  a: 'Use <part name="button" action="open-page" target="...">.',
  button: 'Use <part name="button" action="...">.',
  input: 'Remove it. Orbis draws all forms itself.',
  form: 'Remove it. Orbis draws all forms itself.',
  h1: 'Use h2. Orbis writes the main heading.',
  section: 'Use div or <part name="card">.',
  svg: 'Save the drawing as a .svg file in assets and use <img src="assets/name.svg" alt="">.',
};

function readTags(
  source: string,
  report: Report,
  text: (value: string, place: Place) => void,
  open: (tag: Tag) => void,
  close: (name: string, place: Place) => void,
) {
  const whitespace = /\s*/y;
  let at = 0;
  let line = 1;
  let lineStart = 0;
  const place = (): Place => ({ line, column: at - lineStart + 1 });
  const advance = (to: number) => {
    for (; at < to && at < source.length; at++)
      if (source[at] === '\n') {
        line++;
        lineStart = at + 1;
      }
  };
  while (at < source.length) {
    const start = place();
    if (source.startsWith('<!--', at)) {
      const end = source.indexOf('-->', at + 4);
      if (end < 0) report(start, 'This comment is never closed.', 'Add --> at its end.');
      advance(end < 0 ? source.length : end + 3);
      continue;
    }
    const closing = /^<\/([A-Za-z][\w-]*)\s*>/.exec(source.slice(at, at + 80));
    if (closing?.[1]) {
      close(closing[1].toLowerCase(), start);
      advance(at + closing[0].length);
      continue;
    }
    const opening = /^<([A-Za-z][\w-]*)/.exec(source.slice(at, at + 80));
    if (!opening?.[1]) {
      const next = source.indexOf('<', at + 1);
      const end = next < 0 ? source.length : next;
      if (source[at] === '<') report(start, 'A < on its own is not allowed.', 'Write &lt; for the character itself.');
      else text(source.slice(at, end), start);
      advance(end);
      continue;
    }
    const tag: Tag = { ...start, name: opening[1].toLowerCase(), attributes: [], closed: false };
    advance(at + opening[0].length);
    for (;;) {
      whitespace.lastIndex = at;
      advance(at + (whitespace.exec(source)?.[0].length ?? 0));
      if (at >= source.length) {
        report(start, `<${tag.name}> is never finished.`, 'Add > at its end.');
        return;
      }
      if (source[at] === '>') {
        advance(at + 1);
        break;
      }
      if (source.startsWith('/>', at)) {
        tag.closed = true;
        advance(at + 2);
        break;
      }
      const attribute = /^([A-Za-z][\w:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/.exec(source.slice(at, at + 4096));
      const next = attribute ? source[at + attribute[0].length] : undefined;
      if (!attribute?.[1] || (next !== undefined && !/[\s/>]/.test(next))) {
        report(place(), `<${tag.name}> is not written correctly here.`, 'Write attributes as name="value".');
        const end = source.indexOf('>', at);
        advance(end < 0 ? source.length : end + 1);
        break;
      }
      tag.attributes.push({ ...place(), name: attribute[1].toLowerCase(), value: attribute[2] ?? attribute[3] ?? null });
      advance(at + attribute[0].length);
    }
    open(tag);
  }
}

export function checkTemplate(source: string, name: TemplateName, options: TemplateOptions = {}): CheckedTemplate {
  const messages: Message[] = [];
  return untilTooMany(
    () => readTemplate(source, name, options, messages),
    () => ({ messages, nodes: [], classes: [], assets: [], modules: [] }),
  );
}

function readTemplate(source: string, name: TemplateName, options: TemplateOptions, messages: Message[]): CheckedTemplate {
  const write = createReport(options.file ?? `templates/${name}.html`, messages);
  let held: Parameters<Report>[] | null = null;
  const report: Report = (...message) => {
    if (held) held.push(message);
    else write(...message);
  };
  const api = options.api ?? contractVersion;
  const lists: Record<string, { fields: Record<string, ValueType>; limit?: number }> =
    options.lists ?? Object.fromEntries(Object.entries(knownLists).filter(([, entry]) => belongsTo(entry, name)));
  const counts: Record<string, { type: ValueType }> =
    name === 'widget' ? {} : Object.fromEntries(Object.keys(lists).map((list) => [list, { type: 'number' as const }]));
  const values: Record<string, { type: ValueType }> = {
    ...counts,
    ...(options.data ?? Object.fromEntries(Object.entries(knownData).filter(([, entry]) => belongsTo(entry, name)))),
  };
  const assets = options.assets ? new Set(options.assets) : null;
  const classes = new Set<string>();
  const usedAssets = new Set<string>();
  const usedModules = new Set<string>();
  const usedSlots = new Set<string>();
  const usedParts = new Set<string>();
  const inputs = options.inputs ?? [];
  const usedInputs = new Set<string>();
  let sends = 0;
  const top: TemplateNode[] = [];
  const stack: Open[] = [];
  const page = name.startsWith('page.') ? (name.slice(5).split('.')[0] ?? null) : null;
  const usedCategories = new Set<string>();
  let tabRows = 0;
  const sequence = name === 'startup' || name === 'shutdown';
  let count = 0;
  let opensPages = false;
  /** The element being read names something this engine does not have. */
  let leftOut = false;
  /** It is the other half of something this engine does have. */
  let replaced = false;
  /** Inside something left out only names and what a template may hold are checked, because nobody here knows what belongs into it. */
  let beyond = Boolean(options.absent);
  /** What an element counts for, once it is certain that it stays. */
  let counting: (() => void)[] = [];
  const away = (name: string | null | undefined) => {
    if (typeof name !== 'string' || options.uses?.get(name) !== false) return false;
    leftOut = true;
    return true;
  };
  let seconds = 0;
  const result = (): CheckedTemplate => ({ messages, nodes: top, classes: [...classes], assets: [...usedAssets], modules: [...usedModules] });

  if (source.length > limits.textBytes) {
    report({ line: 1, column: 1 }, `The file is larger than ${limits.textBytes / 1024} KB.`, 'Shorten it.');
    return result();
  }

  const holder = () => stack.findLast(({ decided }) => !decided);
  const around = () => stack.findLast(({ repeat }) => repeat)?.repeat;
  /** A flyout or menu inside a button is a place of its own again. */
  const inButton = () => {
    const holder = stack.findLastIndex(({ control }) => control);
    return holder >= 0 && !stack.slice(holder).some(({ panel }) => panel);
  };
  const selecting = () => Boolean(stack.findLast(({ repeat }) => repeat)?.selects);
  const fields = (list = around()): Record<string, ValueType> =>
    list ? { ...lists[list]?.fields, ...(list === around() && selecting() && { selected: 'flag' as const }) } : {};
  const typeOf = (value: string, list?: string) => own(fields(list), value) ?? own(values, value)?.type;
  const checkName = (name: string, place: Place) => {
    if (isThemeName(name, api) || options.uses?.has(name)) return;
    report(
      place,
      `There is nothing called "${name}".`,
      'Check how it is written, or add it to "uses" in theme.json under the engine that has it.',
      'compatibility',
    );
  };
  const checkValue = (value: string, place: Place, within?: string): string | null => {
    if (beyond) {
      checkName(value, place);
      return null;
    }
    const current = Object.hasOwn(values, value) ? value : currentName('data', value, api);
    if (Object.hasOwn(fields(within), current) || (!within && Object.hasOwn(values, current))) return current;
    if (away(value)) return null;
    if (name === 'widget' && !within && (Object.hasOwn(knownData, value) || Object.hasOwn(knownLists, value))) {
      report(
        place,
        `This widget does not ask for ${Object.hasOwn(knownData, value) ? '' : 'the list '}"${value}".`,
        `Add "${value}" to "data" in widget.json.`,
      );
      return null;
    }
    if (within) {
      report(place, `The list "${within}" has no field "${value}".`, `It has ${Object.keys(fields(within)).join(', ')}.`);
      return null;
    }
    const near = suggest(value, [...Object.keys(fields()), ...Object.keys(values)]);
    const list = Object.entries(lists).find(([, entry]) => Object.hasOwn(entry.fields, value))?.[0];
    report(
      place,
      `There is no value called "${value}" here.`,
      list
        ? `{${value}} works inside <repeat items="${list}">.`
        : valueInfo(value)?.in
          ? `It works in ${filesOf(valueInfo(value)?.in ?? [])}.`
          : near
            ? `Did you mean {${near}}?`
            : 'See the list of values in the reference.',
      list || valueInfo(value) ? 'error' : 'compatibility',
    );
    return null;
  };
  const readWriting = (as: string, type: ValueType | undefined, place: Place): Writing | undefined => {
    const found = writings.find((entry) => entry === as);
    if (!found) {
      if (away(as)) return undefined;
      const near = suggest(as, writings);
      report(place, `"as ${as}" is not known.`, near ? `Did you mean "${near}"?` : `It can be ${writings.join(', ')}.`);
      return undefined;
    }
    const fits =
      as === 'clock' ? type === 'duration' : as.startsWith('kilobytes') ? type === 'bytes' || type === 'rate' : type && amounts.includes(type);
    if (!fits) report(place, `This value cannot be written as ${as}.`, 'Write it without "as".');
    return fits ? found : undefined;
  };
  const readText = (raw: string, place: Place, within?: string): Text => {
    const text: Text = [];
    const add = (value: string) => {
      const written = value.replace(/&(#\d{1,7}|#x[\da-f]{1,6}|[a-z]+);/gi, (whole, code: string) => {
        const point = /^#x/i.test(code) ? Number.parseInt(code.slice(2), 16) : code.startsWith('#') ? Number(code.slice(1)) : null;
        if (point !== null) return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff) ? String.fromCodePoint(point) : '\ufffd';
        const char = own(entities, code.toLowerCase());
        if (!char) report(place, `"${whole}" is not known.`, 'Write the character itself.');
        return char ?? '';
      });
      if (written) text.push(written);
    };
    let line = place.line;
    let column = place.column;
    let last = 0;
    const before = leftOut;
    let missing = false;
    const move = (piece: string) => {
      const breaks = piece.split('\n');
      line += breaks.length - 1;
      column = breaks.length > 1 ? (breaks.at(-1) ?? '').length + 1 : column + piece.length;
    };
    for (const match of raw.matchAll(/\{([^{}]*)\}/g)) {
      const lead = raw.slice(last, match.index);
      add(lead);
      move(lead);
      const [, written = '', as] = /^(.*?)(?:\s+as\s+([\w-]+))?$/.exec((match[1] ?? '').trim()) ?? [];
      leftOut = false;
      const value = checkValue(written, { line, column }, within);
      const writing = as === undefined || !value ? undefined : readWriting(as, typeOf(value, within), { line, column });
      if (beyond && as) checkName(as, { line, column });
      missing ||= leftOut;
      if (leftOut) leftOut = false;
      else if (value && typeOf(value, within) === 'series')
        report({ line, column }, `{${value}} is a row of numbers.`, `Draw it: <part name="chart" kind="line" value="{${value}}"/>.`);
      else if (value) text.push({ value, ...(writing && { as: writing }) });
      move(match[0]);
      last = match.index + match[0].length;
    }
    add(raw.slice(last));
    // One value less leaves the rest of a text. Without any words nothing is left to say.
    leftOut = before || (missing && !text.some((piece) => typeof piece !== 'string' || piece.trim()));
    return text;
  };
  const checkImage = (attribute: Attribute) => {
    const value = attribute.value ?? '';
    if (/^\{[^{}]+\}$/.test(value)) {
      const field = value.slice(1, -1).trim();
      if (typeOf(field) === 'image') return `{${field}}`;
      if (checkValue(field, attribute)) report(attribute, `{${field}} is not a picture.`, 'Use a value that is a picture, such as {icon}.');
      return undefined;
    }
    const path = assetPath(value);
    if (!path || !/\.(?:svg|png|jpe?g|webp)$/i.test(path)) {
      report(
        attribute,
        /^(?:[a-z]+:|\/\/)/i.test(value) ? 'A picture cannot be loaded from outside the folder.' : `"${value}" is not a picture in assets.`,
        'Save an svg, png, jpg or webp file in assets and write src="assets/name.png".',
      );
      return undefined;
    }
    if (assets && !assets.has(path)) {
      const near = suggest(path, assets);
      report(attribute, `The file "${path}" is missing.`, near ? `Did you mean "${near}"?` : 'Add it to the folder.');
      return undefined;
    }
    usedAssets.add(path);
    return path;
  };

  const single = (value: string) => /^\{([^{}]+)\}$/.exec(value.trim())?.[1]?.trim();
  /** What is written on a block, attribute by attribute. Null when it cannot be used. */
  const readBlock = (part: PartName, tag: Tag, given: ReadonlyMap<string, Attribute>): (Block & { shown?: string }) | null => {
    const { kinds = [], plain } = partInfo(part) ?? {};
    const block: Block & { shown?: string } = {};
    let good = true;
    const refuse = (place: Place, message: string, fix: string) => {
      good = false;
      report(place, message, fix);
    };
    const field = (place: Attribute, name: string, types: readonly ValueType[], what: string, within?: string) => {
      const found = checkValue(name, place, within);
      const type = found ? typeOf(found, within) : undefined;
      if (found && type && types.includes(type)) return found;
      if (found) refuse(place, `{${found}} is not ${what}.`, `Use a value of the type ${types.join(' or ')}.`);
      else good = false;
      return undefined;
    };
    const choose = <Name extends string>(entry: Attribute, names: readonly Name[]) => {
      const found = names.find((name) => name === entry.value);
      if (found) return found;
      if (away(entry.value)) return undefined;
      const near = suggest(entry.value ?? '', names);
      refuse(entry, `${entry.name}="${entry.value ?? ''}" is not known.`, near ? `Did you mean "${near}"?` : `It can be ${names.join(', ')}.`);
      return undefined;
    };
    const kind = given.get('kind');
    if (kind) block.kind = choose(kind, kinds);
    else if (kinds.length && !plain) block.kind = kinds[0];
    const items = given.get('items');
    if (items) {
      if (around()) refuse(items, 'A list cannot stand inside another list.', 'Use a value of the type series: value="{days}".');
      block.items = choose(items, Object.keys(lists));
    }
    for (const [name, entry] of given) {
      const written = entry.value?.trim() ?? '';
      const value = single(written);
      switch (name) {
        case 'label':
        case 'detail':
        case 'unit':
        case 'first':
        case 'middle':
        case 'last':
          if (written) block[name] = readText(written, entry, name === 'label' ? block.items : undefined);
          break;
        case 'icon': {
          const found = value
            ? field(entry, value, ['image'], 'a picture')
            : appIcon.test(written)
              ? (written as AppIcon)
              : choose(entry, widgetIcons);
          if (found) block.icon = value ? { value: found } : (found as WidgetIcon | AppIcon);
          break;
        }
        case 'tint': {
          const found = value ? field(entry, value, ['image'], 'the logo of an app or the mark of a provider') : choose(entry, widgetTints);
          if (found) block.tint = value ? { value: found } : (found as WidgetTint);
          break;
        }
        case 'tone': {
          const found = value ? field(entry, value, ['level'], 'a level') : choose(entry, toneNames);
          if (found) block.tone = value ? { value: found } : (found as Tone);
          break;
        }
        case 'success':
        case 'warning':
        case 'error': {
          const rule = /^(above|below) (-?\d+(?:\.\d+)?)$/.exec(written);
          if (rule) block.tones = [...(block.tones ?? []), { tone: name, test: rule[1] as 'above' | 'below', than: Number(rule[2]) }];
          else refuse(entry, `${name} needs above or below and a number.`, `Write for example ${name}="above 90".`);
          break;
        }
        case 'off':
        case 'checked': {
          const found = field(entry, value ?? written, ['flag'], 'yes or no');
          if (found) block[name] = { value: found };
          break;
        }
        case 'step': {
          const pixels = Number(written);
          if (pixels >= 1 && pixels <= 20) block.step = pixels;
          else refuse(entry, 'step is a number of pixels from 1 to 20.', 'Write for example step="2".');
          break;
        }
        case 'full': {
          const number = Number(written);
          if (value) {
            const found = field(entry, value, amounts, 'a number');
            if (found) block.full = { value: found };
          } else if (written && number > 0) block.full = number;
          else refuse(entry, 'full is a number above 0.', 'Write the number that counts as full, for example full="5000".');
          break;
        }
        case 'marked': {
          const found = value ? field(entry, value, ['flag'], 'yes or no', block.items) : choose(entry, markedEntries);
          if (found) block.marked = value ? { value: found } : (found as (typeof markedEntries)[number]);
          if (found === 'now' && !Object.values(fields(block.items)).some((type) => moments.includes(type)))
            refuse(entry, 'Without times nobody knows which entry is now.', 'Use a list with a field of the type time or hour.');
          break;
        }
      }
    }
    const entry = given.get('value');
    if (entry && part !== 'progress') {
      const name = single(entry.value ?? '');
      if (!name) refuse(entry, `"${part}" needs one {value}.`, 'Write for example value="{cpu.percent}".');
      else if (part === 'chart')
        block.shown = field(entry, name, block.items ? amounts : ['series'], block.items ? 'a number' : 'a row of numbers', block.items);
      else if (part === 'gauge') {
        block.shown = field(entry, name, amounts, 'a number');
        if (block.shown && typeOf(block.shown) !== 'percent' && block.full === undefined)
          refuse(entry, `{${name}} is not a percentage.`, 'Use one, or say what counts as full: full="5000" or full="{memory.total}".');
      } else block.shown = field(entry, name, [...amounts, ...moments, 'date', 'text'], 'something to write down');
    } else if (part === 'gauge' || part === 'chart')
      refuse(entry ?? tag, `"${part}" needs value="...".`, `Write for example value="{${part === 'gauge' ? 'cpu.percent' : 'cpu.history'}}".`);
    if (part === 'icon' && !block.icon)
      refuse(tag, '"icon" needs icon="...".', 'Write a name such as icon="power", or icon="{icon}" for the logo of an app.');
    if (part === 'button' && block.icon && !block.label)
      refuse(tag, 'This button only shows an icon, so nobody hears what it does.', 'Add label="...".');
    if (part === 'button' && block.kind === 'round' && !block.icon) refuse(tag, 'A round button shows an icon.', 'Add icon="next".');
    return good ? block : null;
  };

  const needsChoice: { tag: Tag; items: string }[] = [];
  const selectable = new Set<string>();
  const readSelects = (written: Attribute | undefined): Selects | null | undefined => {
    if (!written) return undefined;
    const value = written.value ?? 'none';
    if (value === 'first' || value === 'none') return value;
    report(written, `selects="${value}" is not known.`, 'It can be first or none: whether the first entry is chosen in the beginning.');
    return null;
  };
  const readAttributes = (tag: Tag, part: string | null) => {
    const given = new Map<string, Attribute>();
    const info = part ? partInfo(part) : undefined;
    const allowed = [
      ...(own(allowedAttributes, tag.name) ?? ['class', 'value']),
      ...(info?.template?.attributes ?? []),
      ...(info?.kinds ? ['kind'] : []),
      ...(beyond && tag.name === 'part' ? partAttributes : []),
      ...(tag.name === 'if' && options.uses ? ['uses'] : []),
    ];
    for (const attribute of tag.attributes) {
      if (given.has(attribute.name)) report(attribute, `${attribute.name} is written twice.`, 'Remove one.');
      else if (allowed.includes(attribute.name)) given.set(attribute.name, attribute);
      else if (Object.hasOwn(allowedAttributes, tag.name) && tag.name !== 'img' && !refusedAttribute.test(attribute.name) && away(attribute.name))
        continue;
      else
        report(
          attribute,
          `<${tag.name}${part ? ` name="${part}"` : ''}> has no attribute "${attribute.name}".`,
          attribute.name === 'style'
            ? 'Give it a class and write the rule in the css file.'
            : attribute.name === 'title'
              ? 'Orbis has no hover tooltips. Write the words into the element, or into alt of its picture.'
              : attribute.name.startsWith('on')
                ? 'Templates cannot run code. Use action="..." on a button.'
                : `It knows ${allowed.join(', ')}.`,
        );
    }
    const classList = (given.get('class')?.value ?? '').split(/\s+/).filter(Boolean);
    for (const entry of classList)
      if (/^[A-Za-z][\w-]*$/.test(entry)) classes.add(entry);
      else report(given.get('class') ?? tag, `"${entry}" is not a usable class name.`, 'Use letters, digits and hyphens.');
    return { given, common: classList.length ? { classes: classList } : {} };
  };
  const partOf = (tag: Tag) =>
    tag.name === 'part' ? currentName('part', tag.attributes.find((entry) => entry.name === 'name')?.value ?? '', api) : null;
  const refuseTag = (tag: Tag) => {
    const near = suggest(tag.name, known);
    report(
      tag,
      `<${tag.name}> is not allowed.`,
      own(replacements, tag.name) ??
        (near ? `Did you mean <${near}>?` : `Use ${plainTags.join(', ')}, part, module, slot, repeat, scene, if, tabs, table or chosen.`),
    );
  };
  const checkAbsent = (tag: Tag) => {
    if (!known.includes(tag.name)) return refuseTag(tag);
    const part = partOf(tag);
    const { given } = readAttributes(tag, part);
    if ((tag.name === 'repeat' || tag.name === 'table') && given.has('selects')) selectable.add(given.get('items')?.value ?? '');
    for (const [attribute, entry] of given) {
      const value = entry.value?.trim() ?? '';
      const names = naming.has(attribute) || (attribute === 'target' && given.get('action')?.value === 'open-page');
      if (attribute === 'src' || (attribute === 'icon' && /[/\\]/.test(value))) checkImage(entry);
      else if (!names || value.includes('{')) readText(value, entry);
      else if (!(tag.name === 'module' && isForeignModule(value)) && !(attribute === 'icon' && appIcon.test(value)))
        for (const word of value.split(/\s+/).filter(Boolean)) checkName(word, entry);
    }
  };
  const start = (tag: Tag): Omit<Open, 'tag' | 'children' | 'nodes'> | null => {
    const part = partOf(tag);
    const partRules = part ? partInfo(part)?.template : undefined;
    const { given, common } = readAttributes(tag, part);
    const choice = <Name extends string>(attribute: string, names: Iterable<Name>, required = true): Name | null | undefined => {
      const entry = given.get(attribute);
      if (!entry?.value) {
        if (required) report(entry ?? tag, `<${tag.name}> needs ${attribute}="...".`, `It can be ${[...names].slice(0, 6).join(', ')}.`);
        return required ? null : undefined;
      }
      const list = [...names];
      const found = list.find((value) => value === entry.value);
      if (found) return found;
      if (away(entry.value)) return null;
      const near = suggest(entry.value, list);
      report(entry, `"${entry.value}" is not known here.`, near ? `Did you mean "${near}"?` : `It can be ${list.slice(0, 20).join(', ')}.`);
      return null;
    };

    if (tag.name === 'part') {
      if (!part || !partInfo(part)) {
        if (away(part)) return null;
        const written = given.get('name');
        const near = suggest(part ?? '', Object.keys(parts));
        report(
          written ?? tag,
          part ? `There is no part called "${part}".` : '<part> needs a name.',
          near ? `Did you mean "${near}"?` : 'Write <part name="button">.',
          part ? 'compatibility' : 'error',
        );
        return null;
      }
      const place = given.get('name') ?? tag;
      if (!partRules || !(partRules.in as readonly string[]).includes(name)) {
        if (away(part)) return null;
        report(
          place,
          partRules ? `"${part}" does not belong in ${name}.html.` : `"${part}" is drawn by Orbis and cannot be placed.`,
          partRules ? `It can be used in ${filesOf(partRules.in)}.` : `Change how it looks in the css file with [part="${part}"].`,
        );
        return null;
      }
      const inside = stack.findLast(({ repeat }) => repeat)?.repeat;
      if (partRules.within && inside !== partRules.within) {
        report(place, `"${part}" stands for one entry of a list.`, `Put it inside <repeat items="${partRules.within}">.`);
        return null;
      }
      const once = partRules.once || (part === 'search.field' && !page);
      if (once && (usedParts.has(part) || inside)) {
        report(place, `"${part}" can only be there once.`, 'Remove the others.');
        return null;
      }
      if (partRules.control && inButton()) {
        report(place, 'A button cannot stand inside another button.', 'Move it next to the other one.');
        return null;
      }
      const reason = stack.findLast((open) => open.reason)?.reason;
      if (part === 'power.wake' && reason && reason !== 'suspend') {
        report(
          place,
          `There is nothing to press after "${reason}".`,
          'Move it into <if data="session.reason" is="suspend">. Orbis comes back by itself, or somebody runs orbis in the terminal of the server.',
        );
        return null;
      }
      counting.push(() => usedParts.add(part));
      let action: ActionName | 'reply' | 'send' | undefined;
      let target: Text | undefined;
      const inFrame = page !== null || name === 'window';
      const entry = part !== 'button' && !inFrame && openable.includes(inside ?? '');
      if (entry && (given.has('action') || given.has('target'))) {
        report(given.get('action') ?? given.get('target') ?? tag, `Here "${part}" opens its entry of the list.`, 'Remove action and target.');
        return null;
      }
      const opens = partRules.opens;
      const plain = opens || part === 'list.item';
      if (part === 'list.item' && !selecting() && !given.has('action') && given.has('target'))
        report(given.get('target') ?? tag, 'target needs an action.', 'Add action="...".');
      const says = options.replies && part === 'button' ? given.get('action')?.value : undefined;
      if (says === 'send') {
        if (!inputs.length || sends++ || inside || given.has('target')) {
          report(
            given.get('action') ?? tag,
            '"send" sends everything the person set, once and outside of lists.',
            inputs.length ? 'Keep one such button without target.' : 'Add "inputs", or use action="reply" target="...".',
          );
          return null;
        }
        action = 'send';
      } else if (says === 'reply' && inputs.length) {
        report(given.get('action') ?? tag, 'A view with inputs has no other answers.', 'Use one button with action="send".');
        return null;
      } else if (says === 'reply') {
        const said = given.get('target');
        if (!said?.value?.trim()) {
          report(said ?? tag, '"reply" needs target="...".', 'Write what the person says with it, for example target="Update {title}".');
          return null;
        }
        action = 'reply';
        target = readText(said.value, said);
      } else if (partRules.attributes?.includes('action') && !entry && !(plain && !given.has('action') && !given.has('target'))) {
        const written = given.get('action');
        if (written?.value) written.value = currentName('action', written.value, api);
        const chosen = choice('action', sequence ? sessionActions : (Object.keys(actions) as ActionName[]).filter((entry) => worksIn(entry, name)));
        if (!chosen) return null;
        action = chosen;
        const kind = actions[chosen].target;
        const to = given.get('target');
        const app = Boolean(
          kind &&
            ((kind === 'app' && (name === 'menu.app' || name === 'page.app')) ||
              (kind === 'icon' && (name === 'menu.app' || name === 'menu.icon')) ||
              (name === 'progress' && (kind === 'app' || kind === 'task')) ||
              targetLists[kind]?.includes(inside ?? '')),
        );
        if (chosen === 'open-page')
          counting.push(() => {
            opensPages = true;
          });
        if (part === 'checkbox' && !ticks.includes(chosen)) {
          report(written ?? tag, `A tick box cannot do "${chosen}".`, `It takes ${ticks.join(', ')}. Use a button for the rest.`);
          return null;
        }
        if (kind && !to?.value && !app) {
          report(
            written ?? tag,
            `"${chosen}" needs target="...".`,
            kind === 'app'
              ? 'Write the id of the app, or use it inside <repeat items="apps">.'
              : kind === 'link' || kind === 'server' || kind === 'task' || kind === 'icon'
                ? `Use it inside <repeat items="${targetLists[kind]?.[0]}">.`
                : kind === 'order'
                  ? `Write target="${iconOrders.join('", "')}".`
                  : kind === 'size'
                    ? `Write target="${deskSizes.join('", "')}".`
                    : kind === 'view'
                      ? 'Write a name of your own such as target="classic", or "default".'
                      : kind === 'part'
                        ? 'Write target="page.side".'
                        : 'Write a page such as target="store".',
          );
          return null;
        }
        if (!kind && to) report(to, `"${chosen}" has no target.`, 'Remove it.');
        if ((kind === 'link' || kind === 'server' || kind === 'task' || kind === 'icon') && to)
          report(to, `"${chosen}" ${kind === 'icon' ? 'is about' : 'opens'} its entry of the list.`, 'Remove target.');
        else if (kind && to?.value) {
          if (['order', 'size', 'part'].includes(kind) && away(to.value)) return null;
          if (kind === 'app') {
            if (!/^[a-z0-9][a-z0-9._-]*(?::[a-z0-9][a-z0-9._-]*)?$/i.test(to.value)) {
              report(to, `"${to.value}" is not the id of an app.`, 'Write it as the store shows it in the address, for example "jellyfin:runtipi".');
              return null;
            }
            target = [to.value];
          } else if (kind === 'view') {
            if (!/^[a-z][a-z0-9-]{0,39}$/.test(to.value)) {
              report(to, `"${to.value}" cannot be the name of a view.`, 'Use small letters, digits and hyphens, for example "classic".');
              return null;
            }
            target = [to.value];
          } else if (kind === 'order') {
            if (!(iconOrders as readonly string[]).includes(to.value)) {
              report(to, `Icons cannot be ordered by "${to.value}".`, `Use ${iconOrders.join(', ')}.`);
              return null;
            }
            target = [to.value];
          } else if (kind === 'size') {
            if (!(deskSizes as readonly string[]).includes(to.value)) {
              report(to, `A widget of the desktop cannot be "${to.value}".`, `Use ${deskSizes.join(', ')}.`);
              return null;
            }
            target = [to.value];
          } else if (kind === 'part') {
            if (!(togglable as readonly string[]).includes(to.value)) {
              report(to, `"${to.value}" cannot be hidden this way.`, `It can be ${togglable.join(', ')}.`);
              return null;
            }
            target = [to.value];
          } else {
            const known = currentName('module', to.value, api);
            const reachable = [...pages, ...Object.keys(modules)].filter((entry) => !/^(?:app\.|(?:assistant|search)\b)/.test(entry));
            if (!reachable.includes(known)) {
              if (away(to.value)) return null;
              const near = suggest(to.value, reachable);
              report(
                to,
                `There is no page called "${to.value}".`,
                to.value.startsWith('{')
                  ? 'Leave target out: inside <repeat items="pages"> it opens the entry of the list.'
                  : known.startsWith('assistant')
                    ? 'The assistant opens with action="open-assistant".'
                    : known.startsWith('search')
                      ? 'The search opens with action="search".'
                      : near
                        ? `Did you mean "${near}"?`
                        : `Pages are ${reachable.filter((entry) => !entry.includes('.')).join(', ')}.`,
              );
              return null;
            }
            target = [known];
          }
        }
      }
      let of: string | undefined;
      let by: (typeof choosers)[number] | undefined;
      if (page && (part === 'search.field' || part === 'select')) {
        if (part === 'select') {
          const found = choice('by', choosers);
          if (!found) return null;
          by = found;
        }
        if (by !== 'server') {
          const items = choice('for', Object.keys(lists));
          if (!items) return null;
          if (by === 'category' && !Object.hasOwn(lists[items]?.fields ?? {}, 'category')) {
            report(given.get('for') ?? tag, `The entries of "${items}" have no category.`, 'Use a list of apps.');
            return null;
          }
          of = items;
        } else if (given.has('for')) report(given.get('for') ?? tag, 'The choice of a server counts for the whole page.', 'Remove for.');
      } else if (given.has('for') && !page) report(given.get('for') ?? tag, 'for belongs in the template of a page.', 'Remove it.');
      const folds = given.get('folds')?.value;
      if (given.has('folds') && !/^[a-z][a-z0-9-]{0,39}$/.test(folds ?? '')) {
        report(given.get('folds') ?? tag, 'folds needs a name of your own.', 'Write for example folds="tasks".');
        return null;
      }
      let value: string | undefined;
      if (part === 'progress') {
        const written = given.get('value');
        const wanted = written?.value?.replace(/^\{\s*|\s*\}$/g, '');
        if (written && !wanted) {
          report(
            written,
            `value="..." of "${part}" is empty.`,
            'Write for example value="{cpu.percent}", or leave it out for a bar that only shows that something happens.',
          );
          return null;
        }
        if (written && wanted) {
          const found = checkValue(wanted, written);
          if (!found) return null;
          if (typeOf(found) !== 'percent') {
            report(written, `{${found}} is not a percentage.`, 'Use a value from 0 to 100, such as {memory.percent}.');
            return null;
          }
          value = found;
        }
      }
      const read = readBlock(part as PartName, tag, given);
      if (!read) return null;
      const { shown, ...block } = read;
      value ??= shown;
      return {
        control: Boolean(partRules.control) || (part === 'list.item' && Boolean(action) && !selecting()),
        ...(opens && !action && { opens }),
        panel: part === 'menu' || part === 'start.flyout',
        progress: part === 'progress',
        named: part === 'power.wake',
        finish: (children) => ({
          type: 'part',
          name: part as PartName,
          ...common,
          ...(action && { action }),
          ...(target && { target }),
          ...(value && { value }),
          ...(Object.keys(block).length && { block }),
          ...(of && { of }),
          ...(by && { by }),
          ...(folds && { folds }),
          children,
        }),
      };
    }

    if (tag.name === 'input' && options.inputs) {
      const written = given.get('name');
      const input = inputs.find((entry) => entry === written?.value);
      if (!input) {
        report(
          written ?? tag,
          written?.value ? `There is no input called "${written.value}".` : '<input> needs a name.',
          inputs.length ? `Inputs are ${inputs.join(', ')}.` : 'Describe it in "inputs".',
        );
        return null;
      }
      if (usedInputs.has(input) || around() || inButton()) {
        report(tag, `The input "${input}" can only be there once, outside of lists and buttons.`, 'Move it out, or remove the others.');
        return null;
      }
      usedInputs.add(input);
      return { control: false, finish: () => ({ type: 'input', name: input, ...common }) };
    }

    if ((tag.name === 'module' || tag.name === 'slot') && stack.some(({ progress }) => progress)) {
      report(tag, 'A progress bar cannot show a module or slot.', 'Move it outside the progress bar.');
      return null;
    }

    if (tag.name === 'module') {
      const written = given.get('name');
      const module = currentName('module', written?.value ?? '', api);
      const info = Object.hasOwn(modules, module) ? modules[module as ModuleName] : null;
      if (!info && away(written?.value)) return null;
      const near = suggest(module, Object.keys(modules));
      if (!info && !isForeignModule(module)) {
        report(
          written ?? tag,
          module ? `There is no module called "${module}".` : '<module> needs a name.',
          near ? `Did you mean "${near}"?` : 'See the list of modules in the reference.',
          module ? 'compatibility' : 'error',
        );
        return null;
      }
      if (name === 'widget') {
        report(written ?? tag, 'A widget cannot hold other modules.', 'Show {values} instead.');
        return null;
      }
      if (info?.page && page && info.page !== page) {
        report(
          written ?? tag,
          `"${module}" belongs to the page "${info.page}".`,
          `Use it in page.${info.page}.html, or place a button that opens it.`,
        );
        return null;
      }
      if (info && !page) {
        report(
          written ?? tag,
          `"${module}" is too large for ${name}.html.`,
          `Place a button: <part name="button" action="open-page" target="${module}">.`,
        );
        return null;
      }
      if (usedModules.has(module) || stack.some(({ repeat }) => repeat)) {
        report(written ?? tag, `"${module}" can only be placed once.`, 'Remove the others.');
        return null;
      }
      if (!info)
        report(
          written ?? tag,
          `"${module}" is not part of Orbis.`,
          `It stays empty where this widget is not installed.${near ? ` For the one of Orbis write "${near}".` : ''}`,
          'warning',
        );
      const as = choice('as', moduleViews, false);
      const size = choice('size', widgetSizes, false);
      if (as === null || size === null) return null;
      usedModules.add(module);
      return { control: false, finish: () => ({ type: 'module', name: module, ...(as && { as }), ...(size && { size }), ...common }) };
    }

    if (tag.name === 'slot') {
      const written = given.get('name');
      if (written?.value) written.value = currentName('slot', written.value, api);
      const available = (Object.keys(slots) as SlotName[]).filter((slot) => (slots[slot].in as readonly string[]).includes(name));
      if (!available.length) {
        if (away(written?.value)) return null;
        report(tag, `${name}.html has no slots.`, 'Remove it.');
        return null;
      }
      const slot = choice('name', available);
      if (!slot) return null;
      if (usedSlots.has(slot) || inButton() || stack.some(({ repeat }) => repeat)) {
        report(tag, `The slot "${slot}" can only be there once, outside of lists and buttons.`, 'Remove the others.');
        return null;
      }
      if (slots[slot].required && stack.some(({ tag: around, decided }) => around.name === 'if' && !decided)) {
        report(tag, `The slot "${slot}" always has to be there.`, 'Move it out of <if>.');
        return null;
      }
      usedSlots.add(slot);
      return { control: false, finish: () => ({ type: 'slot', name: slot, ...common }) };
    }

    if (tag.name === 'repeat') {
      if (stack.some(({ repeat }) => repeat)) {
        report(tag, 'A list cannot stand inside another list.', 'Put them next to each other.');
        return null;
      }
      const written = given.get('items');
      if (written?.value && !Object.hasOwn(lists, written.value)) written.value = currentName('list', written.value, api);
      if (name === 'widget' && written?.value && !Object.hasOwn(lists, written.value) && Object.hasOwn(knownLists, written.value)) {
        const shell = (shellLists as readonly string[]).includes(written.value);
        report(
          written,
          `This widget does not ask for the list "${written.value}".`,
          shell ? 'It belongs to the shell of a theme. Remove it.' : `Add "${written.value}" to "data" in widget.json.`,
        );
        return null;
      }
      const items = choice('items', Object.keys(lists));
      if (!items) return null;
      const most = given.get('limit');
      const limit = most ? Number(most.value) : undefined;
      if (limit !== undefined && !(Number.isInteger(limit) && limit > 0 && limit <= limits.listEntries)) {
        report(most ?? tag, `limit is a whole number from 1 to ${limits.listEntries}.`, 'Write for example limit="6".');
        return null;
      }
      const selects = readSelects(given.get('selects'));
      if (selects === null) return null;
      return {
        control: false,
        repeat: items,
        selects: Boolean(selects),
        finish: (children) => ({ type: 'repeat', items, ...(limit && { limit }), ...(selects && { selects }), ...common, children }),
      };
    }

    if (['tabs', 'tab', 'table', 'column', 'chosen'].includes(tag.name) && !page) {
      report(tag, `<${tag.name}> belongs in the template of a page.`, 'Use it in page.<name>.html.');
      return null;
    }
    if (tag.name === 'tabs') {
      if (stack.some(({ tabs, repeat }) => tabs || repeat)) {
        report(tag, 'Tabs cannot stand inside other tabs or a list.', 'Move them out of it.');
        return null;
      }
      const id = tabRows++;
      const tabs = { count: 0 };
      return {
        control: false,
        tabs,
        finish: (children, thinned) => {
          const only = children.filter((child) => child.type === 'tab');
          if (!only.length && thinned) return null;
          if (!only.length) report(tag, 'These tabs are empty.', 'Put <tab label="...">...</tab> inside.');
          else if (only.length < children.length) report(tag, 'Only <tab> can stand directly inside <tabs>.', 'Move the rest into a tab.');
          return only.length ? { type: 'tabs', id, ...(given.has('side') && { side: true as const }), ...common, children: only } : null;
        },
      };
    }
    if (tag.name === 'tab') {
      if (!holder()?.tabs) {
        report(tag, '<tab> belongs directly inside <tabs>.', 'Write <tabs><tab label="...">...</tab></tabs>.');
        return null;
      }
      const label = given.get('label');
      if (!label?.value?.trim()) {
        report(label ?? tag, 'A tab needs its name.', 'Add label="...".');
        return null;
      }
      const icon = given.get('icon') && checkImage({ ...(given.get('icon') as Attribute) });
      const categories = (given.get('category')?.value ?? '').split(/\s+/).filter(Boolean);
      for (const category of categories) {
        if (!Object.hasOwn(modules, category) && away(category)) continue;
        const near = suggest(category, Object.keys(modules));
        if (!Object.hasOwn(modules, category) || modules[category as ModuleName].page !== page)
          report(
            given.get('category') ?? tag,
            `This page has no category "${category}".`,
            near ? `Did you mean "${near}"?` : 'See the list of modules.',
          );
        else if (usedCategories.has(category)) report(given.get('category') ?? tag, `Two tabs stand for "${category}".`, 'Remove it from one.');
        counting.push(() => usedCategories.add(category));
      }
      const words = readText(label.value, label);
      return {
        control: false,
        finish: (children) => ({
          type: 'tab',
          label: words,
          ...(icon && { icon }),
          ...(categories.length && { categories }),
          ...common,
          children,
        }),
      };
    }
    if (tag.name === 'table') {
      if (stack.some(({ repeat }) => repeat) || inButton()) {
        report(tag, 'A table cannot stand inside a list or a button.', 'Move it out of it.');
        return null;
      }
      const items = choice('items', Object.keys(lists));
      const order = choice('order', ['up', 'down'] as const, false);
      const selects = readSelects(given.get('selects'));
      if (!items || order === null || selects === null) return null;
      const sort = given.get('sort')?.value;
      if (sort && !checkValue(sort, given.get('sort') ?? tag, items)) return null;
      let action: ActionName | undefined;
      if (given.has('action') && !away(given.get('action')?.value)) {
        const possible = (Object.keys(actions) as ActionName[]).filter((entry) => targetLists[actions[entry].target ?? '']?.includes(items));
        const found = possible.length ? choice('action', possible) : null;
        if (!possible.length) report(given.get('action') ?? tag, `Nothing can be done with an entry of "${items}".`, 'Remove action.');
        if (found) action = found;
      }
      const columns: TableColumn[] = [];
      return {
        control: false,
        columns,
        repeat: items,
        finish: (children, thinned) => {
          if (children.length) report(tag, 'Only <column> can stand inside <table>.', 'Write <column field="title" label="Name"/>.');
          if (!columns.length && thinned) return null;
          if (!columns.length) report(tag, 'This table has no columns.', 'Write <column field="title" label="Name"/>.');
          return columns.length
            ? {
                type: 'table',
                items,
                columns,
                ...(sort && { sort }),
                ...(order === 'down' && { down: true as const }),
                // A line that opens something has to be reached with the keyboard as well.
                ...((selects ?? action) && { selects: selects ?? 'none' }),
                ...(action && { action }),
                ...common,
                children: [],
              }
            : null;
        },
      };
    }
    if (tag.name === 'column') {
      const table = holder();
      const field = given.get('field');
      const label = given.get('label');
      if (!table?.columns || !table.repeat) {
        report(tag, '<column> belongs directly inside <table>.', 'Write <table items="apps"><column field="title" label="Name"/></table>.');
        return null;
      }
      if (!field?.value || !label) {
        report(tag, 'A column needs field="..." and label="...".', 'Write <column field="title" label="Name"/>.');
        return null;
      }
      const found = checkValue(field.value, field, table.repeat);
      if (!found) return null;
      const type = typeOf(found, table.repeat);
      if (type === 'image' || type === 'series') {
        report(field, `A column cannot show "${found}".`, 'Use a field with words or a number. A picture goes into icon="{icon}".');
        return null;
      }
      const as = given.get('as') && readWriting(given.get('as')?.value ?? '', type, given.get('as') ?? tag);
      const picture = given.get('icon');
      const icon = picture && single(picture.value ?? '');
      if (picture && (!icon || typeOf(icon, table.repeat) !== 'image')) {
        if (away(icon)) return null;
        report(picture, 'The icon of a column is a picture of its entry.', 'Write icon="{icon}".');
        return null;
      }
      const column = { field: found, label: readText(label.value ?? '', label), ...(icon && { icon }), ...(as && { as }) };
      counting.push(() => table.columns?.push(column));
      return { control: false, finish: () => null };
    }
    if (tag.name === 'chosen') {
      if (stack.some(({ repeat }) => repeat)) {
        report(tag, '<chosen> cannot stand inside a list.', 'Move it out of it.');
        return null;
      }
      const items = choice('items', Object.keys(lists));
      if (!items) return null;
      const [not, always] = [given.get('not'), given.get('always')];
      if (not && always) {
        report(not, '<chosen> is there without a choice, or always.', 'Remove not or always.');
        return null;
      }
      counting.push(() => needsChoice.push({ tag, items }));
      const when = not ? 'none' : always ? 'always' : 'some';
      return {
        control: false,
        ...(!not && { repeat: items, single: true }),
        finish: (children) => ({ type: 'chosen', items, when, ...common, children }),
      };
    }

    if (tag.name === 'scene') {
      if (!sequence) {
        report(tag, '<scene> belongs in startup.html and shutdown.html.', 'Remove it.');
        return null;
      }
      if (stack.some(({ tag: around }) => around.name === 'scene')) {
        report(tag, 'A scene cannot stand inside another scene.', 'Put them next to each other. They play in order.');
        return null;
      }
      const written = given.get('seconds');
      const time = written ? Number(written.value) : undefined;
      if (time !== undefined && !(time >= 0.2 && time <= limits.sceneSeconds)) {
        report(written ?? tag, `seconds is a number from 0.2 to ${limits.sceneSeconds}.`, 'Write for example seconds="2".');
        return null;
      }
      const around = holder();
      const total = (around ? (around.seconds ?? 0) : seconds) + (time ?? 0);
      if (total > limits.sceneSeconds) {
        report(tag, `These scenes last longer than ${limits.sceneSeconds} seconds together.`, 'Shorten them. People are waiting.');
        return null;
      }
      if (around) around.seconds = total;
      else seconds = total;
      return { control: false, finish: (children) => ({ type: 'scene', ...(time && { seconds: time }), ...common, children }) };
    }

    if (tag.name === 'if') {
      const written = given.get('data');
      const not = given.get('not');
      if (not?.value) report(not, 'not has no value.', 'Write only the word: <if data="..." not>.');
      const decide = (met: boolean): ReturnType<typeof start> => {
        replaced = met && Boolean(not);
        leftOut ||= met === Boolean(not);
        return { control: false, decided: true, finish: (children) => children };
      };
      const wanted = given.get('uses');
      if (wanted) {
        const met = options.uses?.get(wanted.value ?? '');
        if (met === undefined) {
          report(
            wanted,
            wanted.value ? `"${wanted.value}" is not in "uses" of theme.json.` : 'uses needs a name.',
            'Add it there under the engine that has it, for example "uses": { "1.4": ["name"] }.',
          );
          return null;
        }
        if (['data', 'is', 'above', 'below'].some((other) => given.has(other))) {
          report(tag, '<if uses="..."> asks for nothing else.', 'Put a second <if> inside for more.');
          return null;
        }
        return decide(met);
      }
      if (!written?.value) {
        report(tag, '<if> needs data="...".', 'Write for example <if data="battery.percent" below="20">.');
        return null;
      }
      const value = checkValue(written.value.replace(/^\{\s*|\s*\}$/g, ''), written);
      if (leftOut) {
        leftOut = false;
        return decide(false);
      }
      const tests = (['is', 'above', 'below'] as const).filter((test) => given.has(test));
      const test = tests[0];
      const than = test ? given.get(test) : undefined;
      if (tests.length > 1) report(tag, '<if> compares one thing.', 'Use one of is, above and below. Put a second <if> inside for more.');
      if (test && test !== 'is' && !/^-?\d+(?:\.\d+)?$/.test(than?.value ?? '')) {
        report(than ?? tag, `${test} needs a number.`, `Write for example ${test}="20".`);
        return null;
      }
      const possible = valueInfo(value ?? '')?.values;
      if (test === 'is' && possible && !possible.includes(than?.value ?? '')) {
        if (away(than?.value)) {
          leftOut = false;
          return decide(false);
        }
        const near = suggest(than?.value ?? '', possible);
        report(than ?? tag, `"${value}" is never "${than?.value ?? ''}".`, near ? `Did you mean "${near}"?` : `It can be ${possible.join(', ')}.`);
        return null;
      }
      if (!value) return null;
      return {
        control: false,
        ...(value === 'session.reason' && test === 'is' && !not && than?.value && { reason: than.value }),
        finish: (children) => ({
          type: 'if',
          data: value,
          test: test ?? 'exists',
          ...(than?.value != null && { than: than.value }),
          not: Boolean(not),
          children,
        }),
      };
    }

    const element = plainTags.find((entry) => entry === tag.name);
    if (!element) {
      refuseTag(tag);
      return null;
    }
    if (element === 'img') {
      const src = given.get('src');
      if (!src) {
        report(tag, '<img> needs src="...".', 'Write src="assets/name.png".');
        return null;
      }
      const alt = given.get('alt');
      if (!alt) report(tag, 'This picture has no description.', 'Add alt="what it shows", or alt="" when it is decoration.', 'warning');
      const image = checkImage(src);
      if (!image) return null;
      const description = alt?.value ? readText(alt.value, alt) : [];
      return { control: false, finish: () => ({ type: 'element', tag: 'img', src: image, alt: description, ...common, children: [] }) };
    }
    const measured = given.get('value');
    const written = measured && single(measured.value ?? '');
    const value = written ? checkValue(written, measured) : null;
    if (measured && !leftOut && (!value || typeOf(value) !== 'percent')) {
      if (value || !written)
        report(measured, 'value is a percentage here.', `Write for example <${element} value="{cpu.percent}">, and use var(--value) from 0 to 100.`);
      return null;
    }
    return { control: false, finish: (children) => ({ type: 'element', tag: element, ...common, ...(value && { value }), children }) };
  };

  const finish = (open: Open) => {
    const made = open.finish(open.children, Boolean(open.thinned));
    const node = Array.isArray(made) ? null : made;
    const idle = open.opens && node && !holdsPart(open.children, open.opens);
    if (idle && open.thinned) return;
    if (made) (stack.at(-1)?.children ?? top).push(...(Array.isArray(made) ? made : [made]));
    if (idle)
      report(open.tag, 'Nothing happens here when somebody presses it.', `Give it action="...", or put <part name="${open.opens}"> inside it.`);
    if (open.repeat && !open.single && count - open.nodes > limits.repeatNodes)
      report(open.tag, `One entry of this list has more than ${limits.repeatNodes} elements.`, 'Make the entry simpler.');
    if (
      open.control &&
      !open.named &&
      node?.type === 'part' &&
      node.name !== 'select' &&
      node.name !== 'search.field' &&
      !node.block?.label &&
      !hasText(node.children)
    )
      report(
        open.tag,
        'This button has no words, so a screen reader cannot name it.',
        'Add text, or a picture with alt="...".',
        node.action === 'send' ? 'error' : 'warning',
      );
  };

  const read = (tag: Tag): ReturnType<typeof start> => {
    beyond = stack.at(-1)?.absent ?? Boolean(options.absent);
    if (!beyond) {
      leftOut = replaced = false;
      counting = [];
      held = [];
      const started = start(tag);
      const found = held;
      held = null;
      if (!leftOut) {
        for (const message of found) report(...message);
        for (const count of counting) count();
        return started;
      }
      if (!replaced) for (const open of stack) open.thinned = true;
      beyond = true;
    }
    checkAbsent(tag);
    return { control: false, absent: true, finish: () => null };
  };

  let stopped = false;
  readTags(
    source,
    report,
    (raw, place) => {
      if (stopped || (!raw.trim() && (raw.includes('\n') || !raw))) return;
      beyond = stack.at(-1)?.absent ?? Boolean(options.absent);
      const lead = /^\s*/.exec(raw)?.[0] ?? '';
      const text = readText(raw, place).map((piece) => (typeof piece === 'string' ? piece.replace(/[ \t\r\n]+/g, ' ') : piece));
      const first = text[0];
      if (lead.includes('\n') && typeof first === 'string') text[0] = first.trimStart();
      if (text.length && ++count) (stack.at(-1)?.children ?? top).push({ type: 'text', text });
    },
    (tag) => {
      if (stopped) return;
      if (++count > limits.templateNodes || stack.length >= limits.templateDepth) {
        stopped = true;
        report(
          tag,
          count > limits.templateNodes
            ? `There are more than ${limits.templateNodes} elements.`
            : `Elements are nested more than ${limits.templateDepth} deep.`,
          'Make the template simpler.',
        );
        return;
      }
      const started = read(tag);
      const open: Open = { tag, children: [], nodes: count, ...(started ?? { control: false, finish: () => null }) };
      const empty = tag.name === 'column' || tag.name === 'img' || tag.name === 'module' || tag.name === 'slot';
      if (tag.closed || tag.name === 'img' || tag.name === 'input') finish(open);
      else {
        stack.push(open);
        if (empty && started && !started.absent)
          open.finish = (children) => {
            if (children.length) report(tag, `<${tag.name}> holds nothing.`, `Write <${tag.name} name="..."/> and put the rest after it.`);
            return started.finish([], false);
          };
      }
    },
    (closing, place) => {
      if (stopped || closing === 'img' || closing === 'input') return;
      const index = stack.findLastIndex(({ tag }) => tag.name === closing);
      if (index < 0) {
        report(place, `</${closing}> closes nothing.`, 'Remove it.');
        return;
      }
      while (stack.length > index) {
        const open = stack.pop();
        if (!open) break;
        if (stack.length > index) report(open.tag, `<${open.tag.name}> is never closed.`, `Add </${open.tag.name}>.`);
        finish(open);
      }
    },
  );
  for (let open = stack.pop(); open; open = stack.pop()) {
    if (!stopped) report(open.tag, `<${open.tag.name}> is never closed.`, `Add </${open.tag.name}>.`);
    finish(open);
  }

  if (options.absent) return { ...result(), nodes: [] };

  const note = (nodes: readonly TemplateNode[]) => {
    for (const node of nodes) {
      if ((node.type === 'repeat' || node.type === 'table') && node.selects) selectable.add(node.items);
      if ('children' in node) note(node.children);
    }
  };
  note(top);
  for (const { tag, items } of needsChoice)
    if (!selectable.has(items))
      report(tag, `Nothing here lets somebody choose one of "${items}".`, `Add selects to <repeat items="${items}"> or <table items="${items}">.`);
  const end = { line: source.split('\n').length, column: 1 };
  for (const slot of Object.keys(slots) as SlotName[])
    if (slots[slot].required && (slots[slot].in as readonly string[]).includes(name) && !usedSlots.has(slot))
      report(
        end,
        `The slot "${slot}" is missing.`,
        `Add <slot name="${slot}"/> where ${slot === 'windows' ? 'pages and windows' : 'it'} should appear.`,
      );
  for (const input of inputs)
    if (!usedInputs.has(input)) report(end, `The input "${input}" is nowhere in the template.`, `Add <input name="${input}"/>.`);
  if (name === 'window')
    for (const [part, fix] of [
      ['window.title', 'Add <part name="window.title">{window.title}</part>. It moves the window.'],
      ['window.controls', 'Add <part name="window.controls"/>. Orbis puts the buttons there.'],
    ] as const)
      if (!usedParts.has(part)) report(end, `This window has no "${part}".`, fix);
  if (name === 'menu.app') {
    const offered = new Set(actionsIn(top));
    const missing = appActions.filter((action) => !offered.has(action));
    if (missing.length)
      report(
        end,
        `This menu does not offer ${missing.join(', ')}.`,
        'Orbis adds them at the end of it, so that nothing is lost. Add them where they fit best.',
        'warning',
      );
  }
  if (name === 'progress') {
    const offered = new Set(actionsIn(top));
    for (const [action, problem, word] of [
      ['cancel-task', 'Nothing here cancels the operation.', 'Cancel'],
      ['close-window', 'Nothing here closes this window once it is over.', 'Close'],
    ] as const)
      if (!offered.has(action)) report(end, problem, `Add <part name="button" action="${action}">${word}</part>.`);
    if (!usedParts.has('progress')) report(end, 'This window shows no progress.', 'Add <part name="progress" value="{task.percent}"/>.', 'warning');
  }
  if (name === 'power') {
    const offered = new Set(actionsIn(top));
    const chooses = usedSlots.has('choice');
    if (!offered.has('cancel')) report(end, 'Nothing here closes this box.', 'Add <part name="button" action="cancel">Cancel</part>.');
    if (chooses !== offered.has('confirm-choice'))
      report(
        end,
        chooses ? 'Nothing here does what the choice shows.' : '"confirm-choice" has nothing to confirm.',
        'Use <slot name="choice"/> and <part name="button" action="confirm-choice">OK</part> together.',
      );
    const missing = endings.filter((action) => ![action, `${action}-orbis`, `${action}-server`].some((entry) => offered.has(entry)));
    if (missing.length && !chooses && !listsChoices(top))
      report(
        end,
        `This box does not offer ${missing.join(', ')}.`,
        'Add <part name="power.choice" action="..."> for each, or <repeat items="choices"> for all of them.',
        'warning',
      );
  }
  if (name === 'shutdown' && !usedParts.has('power.wake'))
    report(
      end,
      'Nothing here wakes Orbis after Suspend.',
      'Add <part name="power.wake"/> inside <if data="session.reason" is="suspend">. Until then Orbis adds its own button.',
      'warning',
    );
  if (name === 'dock' && !opensPages)
    report(
      end,
      'This menu has no way to open the pages of Orbis.',
      'Add <repeat items="pages"><part name="button" action="open-page">{title}</part></repeat>.',
    );
  if (name === 'topbar' && !usedSlots.has('tray'))
    report(
      end,
      'This bar does not show what Orbis is doing.',
      'Add <slot name="tray"/>, the controls for operations, connections and logging out.',
      'warning',
    );
  if (name === 'shell') {
    if (!opensPages && !['taskbar.start', 'start.item', 'desktop.icon', 'search.field'].some((part) => usedParts.has(part)))
      report(
        end,
        'This shell has no way to open the pages of Orbis.',
        'Add <part name="taskbar.start"/>, <part name="search.field"/>, or list the pages with <repeat items="pages">.',
      );
    if (!usedParts.has('taskbar.task'))
      report(
        end,
        'Minimised windows are not listed anywhere.',
        'Add <repeat items="windows"><part name="taskbar.task">{title}</part></repeat>. Until then Orbis hides the minimise button.',
        'warning',
      );
  }
  return result();
}

const worksIn = (action: ActionName, name: TemplateName) => {
  const info: { target: string | null; in?: readonly TemplateName[] } = actions[action];
  return !info.in || info.in.includes(name);
};

const actionsIn = (nodes: readonly TemplateNode[]): string[] =>
  nodes.flatMap((node) => ('children' in node ? [...(node.type === 'part' && node.action ? [node.action] : []), ...actionsIn(node.children)] : []));

const somewhere = (nodes: readonly TemplateNode[], fits: (node: TemplateNode) => boolean): boolean =>
  nodes.some((node) => fits(node) || ('children' in node && somewhere(node.children, fits)));
const listsChoices = (nodes: readonly TemplateNode[]) =>
  somewhere(
    nodes,
    (node) =>
      node.type === 'repeat' &&
      node.items === 'choices' &&
      somewhere(node.children, (entry) => entry.type === 'part' && entry.name === 'power.choice'),
  );

const holdsPart = (nodes: readonly TemplateNode[], name: PartName): boolean =>
  nodes.some(
    (node) => (node.type === 'part' && node.name === name) || ((node.type === 'if' || node.type === 'chosen') && holdsPart(node.children, name)),
  );

function hasText(nodes: readonly TemplateNode[]): boolean {
  return nodes.some((node) => {
    if (node.type === 'text') return node.text.some((piece) => typeof piece !== 'string' || piece.trim());
    if (node.type === 'element' && node.tag === 'img') return Boolean(node.alt?.length);
    return 'children' in node && hasText(node.children);
  });
}
