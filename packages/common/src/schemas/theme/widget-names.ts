import type { JsonNode } from './json.js';
import type { WidgetManifest } from './manifest.js';
import type { Report } from './messages.js';
import { data as knownData, lists as knownLists, suggest, type ValueType } from './registry.js';
import { checkTemplate, type TemplateNode, type TemplateOptions, type Text } from './template.js';
import { ownPrefix } from './basics.js';
import type { WidgetSource } from './widget-source.js';

const count = { type: 'number' as const };
/** What the template of a widget may name: what it asks Orbis for in "data", and what it reads from its own source. */
export function widgetNames({ data: wanted, source }: Pick<WidgetManifest, 'data' | 'source'>): Required<Pick<TemplateOptions, 'data' | 'lists'>> {
  const names = new Set<string>(wanted);
  const own = <Value>(entries: Record<string, Value> = {}) => Object.entries(entries).map(([name, value]) => [ownPrefix + name, value] as const);
  return {
    data: Object.fromEntries([
      // A list by its name is how many entries it has.
      ...Object.keys(knownLists)
        .filter((name) => names.has(name))
        .map((name) => [name, count] as const),
      ...own(source?.lists).map(([name]) => [name, count] as const),
      ['widget.size', { type: 'text' as const }],
      ['theme', { type: 'text' as const }],
      ...Object.entries(knownData).filter(([name]) => names.has(name)),
      ...own(source?.values),
      ...own(source?.picks),
    ]),
    lists: Object.fromEntries([
      ...Object.entries(knownLists).filter(([name]) => names.has(name)),
      ...own(source?.lists).map(
        ([name, { limit, fields }]) =>
          [
            name,
            { limit, fields: Object.fromEntries(Object.entries(fields).map(([field, { type }]) => [field, type])) as Record<string, ValueType> },
          ] as const,
      ),
    ]),
  };
}

/** From the mildest to the most urgent. A widget that needs nobody has "none". */
export const attentionLevels = ['notice', 'warn', 'critical'] as const;
export type AttentionLevel = (typeof attentionLevels)[number];
/** One condition as <if> writes it. With `items` it holds as soon as one entry of the list meets it. */
export type AttentionRule = Pick<Extract<TemplateNode, { type: 'if' }>, 'data' | 'test' | 'than' | 'not'> & {
  level: AttentionLevel;
  items?: string;
  text: Text;
};
const maximumRules = 10;
const ruleFields = ['level', 'items', 'data', 'is', 'above', 'below', 'not', 'text'];

/** The rules are read by the checker of templates, so a condition means the same in both places. */
export function readAttention(entry: JsonNode | undefined, names: ReturnType<typeof widgetNames>, api: number, report: Report): AttentionRule[] {
  if (!entry) return [];
  const example = 'Write [{ "level": "warn", "data": "storage.percent", "above": 90, "text": "The disk is {storage.percent} full" }].';
  if (entry.type !== 'array') {
    report(entry, '"attention" is a list.', example);
    return [];
  }
  if (entry.items.length > maximumRules) report(entry, `"attention" has more than ${maximumRules} entries.`, 'Remove some.');
  return entry.items.slice(0, maximumRules).flatMap((node): AttentionRule[] => {
    if (node.type !== 'object') {
      report(node, 'An entry of "attention" is an object.', example);
      return [];
    }
    let good = true;
    const refuse = (message: string, fix: string, place: Parameters<Report>[0] = node) => {
      good = false;
      report(place, message, fix);
    };
    for (const [name, { key }] of node.entries) {
      if (ruleFields.includes(name)) continue;
      const near = suggest(name, ruleFields);
      refuse(`"${name}" is not known in "attention".`, near ? `Did you mean "${near}"?` : `It can hold ${ruleFields.join(', ')}.`, key);
    }
    const at = (name: string) => node.entries.get(name)?.node;
    const word = (name: string) => {
      const found = at(name);
      if (!found) return undefined;
      const value = found.type === 'string' || found.type === 'number' || found.type === 'boolean' ? String(found.value) : undefined;
      if (value !== undefined && (name === 'text' || !/["<>]/.test(value))) return value;
      refuse(`"${name}" cannot be used like this.`, 'Write text, a number, true or false.', found);
      return undefined;
    };
    const wanted = word('level');
    const level = attentionLevels.find((name) => name === wanted);
    if (!level) refuse('"level" is missing or not known.', `Use ${attentionLevels.join(', ')}.`, at('level') ?? node);
    const text = word('text')?.trim();
    if (!text || text.length > 200)
      refuse(
        '"text" is missing or longer than 200 characters.',
        'Say in a few words what is wrong. It is read aloud and shown when somebody points at it.',
        at('text') ?? node,
      );
    const data = word('data');
    if (!data) refuse('"data" is missing.', 'Name the value this entry looks at, for example "storage.percent".');
    const tests = (['is', 'above', 'below'] as const).flatMap((name) => {
      const than = word(name);
      return than === undefined ? [] : [`${name}="${than}"`];
    });
    const items = word('items');
    const not = word('not');
    if (not !== undefined && not !== 'true' && not !== 'false') refuse('"not" is true or false.', 'Write it without quotes.', at('not') ?? node);
    if (!good || !level) return [];
    const condition = `<if data="${data}" ${tests.join(' ')}${not === 'true' ? ' not' : ''}>${text?.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</if>`;
    const checked = checkTemplate(items === undefined ? condition : `<repeat items="${items}">${condition}</repeat>`, 'widget', { ...names, api });
    for (const { message, fix, level: weight } of checked.messages) {
      if (weight === 'error') good = false;
      report(node, message, fix, weight);
    }
    const [top] = checked.nodes;
    const found = top?.type === 'repeat' ? top.children[0] : top;
    if (!good || found?.type !== 'if') return [];
    return [
      {
        level,
        ...(top?.type === 'repeat' && { items: top.items }),
        data: found.data,
        test: found.test,
        ...(found.than !== undefined && { than: found.than }),
        not: found.not,
        text: found.children.flatMap((child) => (child.type === 'text' ? child.text : [])),
      },
    ];
  });
}

/** The part of a source that the widget really shows or judges. Orbis reads and hands out nothing else. */
export function usedSource(source: WidgetSource, nodes: readonly TemplateNode[], attention: readonly AttentionRule[] = []): WidgetSource {
  const values = new Set<string>();
  const lists = new Map<string, Set<string>>();
  const use = (name: string, list?: string) => {
    const field = list?.startsWith(ownPrefix) && source.lists[list.slice(ownPrefix.length)]?.fields;
    if (list && field && Object.hasOwn(field, name)) lists.get(list)?.add(name);
    else if (Object.hasOwn(source.lists, name.slice(ownPrefix.length)) && !Object.hasOwn(source.values, name.slice(ownPrefix.length))) enter(name);
    else values.add(name);
  };
  const enter = (list: string) => {
    if (!lists.has(list)) lists.set(list, new Set());
    return list;
  };
  const read = (text: Text = [], list?: string) => {
    for (const piece of text) if (typeof piece !== 'string') use(piece.value, list);
  };
  const walk = (entries: readonly TemplateNode[], list?: string) => {
    for (const node of entries) {
      if (node.type === 'text') read(node.text, list);
      if (node.type === 'element') read(node.alt, list);
      if (node.type === 'part') {
        read(node.target, list);
        const { block } = node;
        // A chart of a list names the fields of that list.
        const from = block?.items ? enter(block.items) : list;
        if (node.value) use(node.value, from);
        read(block?.label, from);
        if (typeof block?.marked === 'object') use(block.marked.value, from);
        if (block?.marked === 'now')
          for (const [name, { type }] of Object.entries(source.lists[from?.slice(ownPrefix.length) ?? '']?.fields ?? {}))
            if (type === 'time' || type === 'hour') use(name, from);
        for (const text of [block?.detail, block?.unit, block?.first, block?.middle, block?.last]) read(text, list);
        for (const known of [block?.icon, block?.tint, block?.tone, block?.off, block?.full]) if (typeof known === 'object') use(known.value, list);
      }
      if (node.type === 'if') use(node.data, list);
      if ('children' in node) walk(node.children, node.type === 'repeat' ? enter(node.items) : list);
    }
  };
  walk(nodes);
  for (const { items, data, text } of attention) {
    const list = items === undefined ? undefined : enter(items);
    use(data, list);
    read(text, list);
  }
  const picks = Object.entries(source.picks ?? {}).filter(([name]) => values.has(ownPrefix + name));
  for (const [, { list, field, by }] of picks) for (const name of [field, by]) use(name, enter(ownPrefix + list));
  const only = <Value>(entries: Record<string, Value>, keep: (name: string) => boolean) =>
    Object.fromEntries(Object.entries(entries).filter(([name]) => keep(name)));
  const { picks: _unused, ...rest } = source;
  return {
    ...rest,
    values: only(source.values, (name) => values.has(ownPrefix + name)),
    ...(picks.length && { picks: Object.fromEntries(picks) }),
    lists: Object.fromEntries(
      Object.entries(only(source.lists, (name) => lists.has(ownPrefix + name))).map(([name, list]) => [
        name,
        { ...list, fields: only(list.fields, (field) => lists.get(ownPrefix + name)?.has(field) === true) },
      ]),
    ),
  };
}

const sizeName = 'widget.size';
/** What one size shows in one theme. Other conditions depend on values, so both of their sides count. */
export function shownNodes(nodes: readonly TemplateNode[], size: string, theme = 'orbis'): TemplateNode[] {
  return nodes.flatMap((node): TemplateNode[] => {
    if (node.type === 'if' && (node.data === sizeName || node.data === 'theme') && node.test === 'is')
      return (node.than === (node.data === sizeName ? size : theme)) === node.not ? [] : shownNodes(node.children, size, theme);
    return ['children' in node ? { ...node, children: shownNodes(node.children, size, theme) } : node];
  });
}
/** The themes a template says something about. */
export const namedThemes = (nodes: readonly TemplateNode[]): string[] => [
  ...new Set(
    nodes.flatMap((node): string[] => [
      ...(node.type === 'if' && node.data === 'theme' && node.than ? [node.than] : []),
      ...('children' in node ? namedThemes(node.children) : []),
    ]),
  ),
];

const flat = (nodes: readonly TemplateNode[]): TemplateNode[] => nodes.flatMap((node) => [node, ...('children' in node ? flat(node.children) : [])]);
const partsOf = (nodes: readonly TemplateNode[]) => flat(nodes).flatMap((node) => (node.type === 'part' ? [node] : []));
const heroes = ['value', 'gauge', 'chart', 'icons', 'clock'];
const lively = [...heroes, 'icon', 'status'];
/** Every name and action in a piece of a template. */
const saysOf = (nodes: readonly TemplateNode[]) =>
  new Set(
    JSON.stringify(nodes, (key, value) => (key === 'data' && (value === sizeName || value === 'theme') ? undefined : value)).match(
      /"(?:value|data|items|action)":"[^"]+"/g,
    ),
  );

type Note = (message: string, fix: string) => void;
/** A widget that is only words is refused, together with the block that would show the same better. */
export function checkLook(
  { sizes, icon }: Pick<WidgetManifest, 'sizes' | 'icon'>,
  nodes: readonly TemplateNode[],
  inTemplate: Note,
  inManifest: Note,
) {
  const tiles = sizes.filter((size) => size !== 'bar');
  if (tiles.length && !icon)
    inManifest('"icon" is missing.', 'Add one that fits, for example "icon": "power". The list of icons is in the reference.');
  // What themes the template does not name get is what a theme without a name gets.
  const looks = [...new Set(['orbis', '', ...namedThemes(nodes)])];
  const said = new Set<string>();
  const note: (theme: string) => Note = (theme) => (message, fix) => {
    if (said.has(message)) return;
    said.add(message);
    inTemplate(theme && theme !== 'orbis' ? `In the theme "${theme}": ${message}` : message, fix);
  };
  for (const [size, theme] of tiles.flatMap((size) => looks.map((theme) => [size, theme] as const))) {
    const inTheme = note(theme);
    const shown = shownNodes(nodes, size, theme);
    if (!partsOf(shown).some(({ name }) => heroes.includes(name)))
      inTheme(
        `The size ${size} shows only words.`,
        'Give it one large block: <part name="value"> for a number, <part name="gauge"> for how much of something, <part name="chart"> for numbers over time, <part name="icons"> for apps.',
      );
    for (const node of flat(shown)) {
      if (node.type === 'element' && (node.tag === 'h2' || node.tag === 'h3'))
        inTheme(`The size ${size} has a heading of its own.`, 'Write <part name="widget.header">Title</part>. Every theme gives it its own form.');
      if (node.type === 'repeat' && !partsOf(node.children).some(({ name }) => lively.includes(name)))
        inTheme(
          `The list "${node.items}" is only words in the size ${size}.`,
          'Give each entry an <part name="icon">, a <part name="gauge" kind="bar"> or a <part name="status">, or draw the whole list as <part name="chart"> or <part name="icons">.',
        );
    }
  }
  const themed = flat(nodes).flatMap((node) => (node.type === 'if' && node.data === 'theme' && node.test === 'is' && !node.not ? node.children : []));
  const everywhere = saysOf(withoutThemes(nodes));
  for (const said of saysOf(themed)) {
    const [, kind = '', name = ''] = /"(.*?)":"(.*)"/.exec(said) ?? [];
    if (!everywhere.has(said) && !everywhere.has(`"value":"${name}"`) && !everywhere.has(`"data":"${name}"`))
      inTemplate(
        `Only one theme would ${kind === 'action' ? 'offer' : 'show'} "${name}".`,
        'A theme can get another kind of a block, another order or a shorter text, but the same contents. Show it everywhere, or nowhere.',
      );
  }
}
const withoutThemes = (nodes: readonly TemplateNode[]): TemplateNode[] =>
  nodes.flatMap((node): TemplateNode[] => {
    if (node.type === 'if' && node.data === 'theme' && !node.not) return [];
    return ['children' in node ? { ...node, children: withoutThemes(node.children) } : node];
  });
