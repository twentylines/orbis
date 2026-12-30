import type { ViewNode } from '@runtipi/common/schemas/template-view';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import type { ReactNode } from 'react';
import { own, type TemplateHost } from '@/modules/widgets/template-view';

export type Part = Extract<ViewNode, { type: 'part' }>;

/** What a click on an entry opens: its own action, or what its line of the list stands for. */
export function pressOf({ press, row }: Pick<Part, 'press' | 'row'>, host: Pick<TemplateHost, 'press'>): (() => void) | undefined {
  if (press) return host.press(press);
  const id = typeof row?.id === 'string' ? row.id : '';
  const target = id.slice(id.indexOf(':') + 1);
  if (id.startsWith('page:')) return host.press({ action: 'open-page', target });
  if (id.startsWith('ask:')) return host.press({ action: 'open-assistant', target });
  if (id.startsWith('link:')) return host.press({ action: 'open-link', target });
  return id.startsWith('app:') ? host.press({ action: 'open-app', target }) : undefined;
}

/** The name an icon of the desktop is kept under. */
export function iconIdOf({ press, row }: Pick<Part, 'press' | 'row'>): string | undefined {
  if (press?.action === 'open-page' && press.target) return `page:${press.target.replace(/^page:/, '')}`;
  const id = typeof row?.id === 'string' ? row.id : '';
  return /^(?:app|link|page):/.test(id) ? id : undefined;
}

const steady = ['running', 'stopped', 'missing', 'failed', 'paused'];
/** What an entry stands for and how that is doing, as the states of its part. */
export function statusOf(row?: WidgetRow) {
  const id = typeof row?.id === 'string' ? row.id : '';
  const status = typeof row?.status === 'string' ? (steady.includes(row.status) ? row.status : 'busy') : undefined;
  return {
    ...(status && { 'data-status': status }),
    ...(id.startsWith('app:') && { 'data-app': id.slice(4), 'data-source': 'app' }),
    ...(id.startsWith('link:') && { 'data-source': 'link' }),
    ...(id.startsWith('bin:') && { 'data-removed': id.slice(4) }),
    ...(row?.new === true && { 'data-new': true }),
    ...(row?.update === true && { 'data-update': true }),
  };
}

/** An entry that cannot be used here is left out. */
export function StartItem({ node, open, children }: { node: Part; open: (() => void) | undefined; children: ReactNode }) {
  return open ? (
    <button type="button" part="start.item" className="shell-control" {...statusOf(node.row)} {...own(node.classes)} onClick={open}>
      {children}
    </button>
  ) : null;
}

export const usesPart = (nodes: readonly TemplateNode[], ...names: string[]): boolean =>
  nodes.some((node) => (node.type === 'part' && names.includes(node.name)) || ('children' in node && usesPart(node.children, ...names)));

export const usesSlot = (nodes: readonly TemplateNode[], name: string): boolean =>
  nodes.some((node) => (node.type === 'slot' && node.name === name) || ('children' in node && usesSlot(node.children, name)));

export const usesAction = (nodes: readonly TemplateNode[], ...names: string[]): boolean =>
  nodes.some((node) => (node.type === 'part' && names.includes(node.action ?? '')) || ('children' in node && usesAction(node.children, ...names)));
