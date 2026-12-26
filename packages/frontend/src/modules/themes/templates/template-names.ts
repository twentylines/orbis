import type { TemplateScope } from '@runtipi/common/schemas/template-view';
import { data as knownData, lists as knownLists } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode, Text } from '@runtipi/common/schemas/theme/template';

export const themeTypes: TemplateScope['types'] = {
  values: Object.fromEntries(Object.entries(knownData).map(([name, { type }]) => [name, type])),
  lists: Object.fromEntries(Object.entries(knownLists).map(([name, { fields }]) => [name, fields])),
};

/** Every value and list a template names, so that nothing else is read. */
export function namesIn(nodes: readonly TemplateNode[]): Set<string> {
  const names = new Set<string>();
  const text = (pieces?: Text) => {
    for (const piece of pieces ?? []) if (typeof piece !== 'string') names.add(piece.value);
  };
  const walk = (list: readonly TemplateNode[]) => {
    for (const node of list) {
      if (node.type === 'text') text(node.text);
      if (node.type === 'element') {
        text(node.alt);
        const field = /^\{(.+)\}$/.exec(node.src ?? '')?.[1];
        if (field) names.add(field);
      }
      if (node.type === 'part') {
        text(node.target);
        if (node.value) names.add(node.value);
        if (node.of) names.add(node.of);
        for (const flag of [node.block?.off, node.block?.checked]) if (flag) names.add(flag.value);
      }
      if (node.type === 'slot') names.add(`slot ${node.name}`);
      if (node.type === 'repeat' || node.type === 'chosen' || node.type === 'table') names.add(node.items);
      if (node.type === 'table') for (const { label } of node.columns) text(label);
      if (node.type === 'tab') text(node.label);
      if (node.type === 'if') names.add(node.data);
      if ('children' in node) walk(node.children);
    }
  };
  walk(nodes);
  return names;
}
