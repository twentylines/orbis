import type { JsonNode } from './json.js';
import type { WidgetManifest } from './manifest.js';
import type { Report } from './messages.js';
import { data as knownData, lists as knownLists, suggest, type ValueType } from './registry.js';
import { checkTemplate, type TemplateNode, type TemplateOptions, type Text } from './template.js';
import { ownPrefix, type WidgetSource } from './widget-source.js';

/** What the template of a widget may name: what it asks Orbis for in "data", and what it reads from its own source. */
export function widgetNames({ data: wanted, source }: Pick<WidgetManifest, 'data' | 'source'>): Required<Pick<TemplateOptions, 'data' | 'lists'>> {
  const names = new Set<string>(wanted);
  const own = <Value>(entries: Record<string, Value> = {}) => Object.entries(entries).map(([name, value]) => [ownPrefix + name, value] as const);
  return {
    data: Object.fromEntries([
      ['widget.size', { type: 'text' as const }],
      ...Object.entries(knownData).filter(([name]) => names.has(name)),
      ...own(source?.values),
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
        if (node.value) use(node.value, list);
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
  const only = <Value>(entries: Record<string, Value>, keep: (name: string) => boolean) =>
    Object.fromEntries(Object.entries(entries).filter(([name]) => keep(name)));
  return {
    ...source,
    values: only(source.values, (name) => values.has(ownPrefix + name)),
    lists: Object.fromEntries(
      Object.entries(only(source.lists, (name) => lists.has(ownPrefix + name))).map(([name, list]) => [
        name,
        { ...list, fields: only(list.fields, (field) => lists.get(ownPrefix + name)?.has(field) === true) },
      ]),
    ),
  };
}
