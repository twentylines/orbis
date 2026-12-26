import { resolveTemplate, type TemplateScope } from '@runtipi/common/schemas/template-view';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { useQuery } from '@tanstack/react-query';
import { useState, type Ref } from 'react';
import { getInstalledAppsOptions, getLinksOptions } from '@/api-client/@tanstack/react-query.gen';
import { useDesktopPreferences } from '@/desktop/preferences';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useFormat } from '../templates/page-arrangement';
import { binRows } from './icon-actions';
import type { Carried } from './icon-drag';
import { iconPlace } from './icon-selection';
import { statusOf, usesPart } from './shell-parts';

type Repeat = Extract<TemplateNode, { type: 'repeat' }>;
const listsOfIcons = (nodes: readonly TemplateNode[]): Repeat[] =>
  nodes.flatMap((node) =>
    node.type === 'repeat' && usesPart(node.children, 'desktop.icon') ? [node] : 'children' in node ? listsOfIcons(node.children) : [],
  );

/** Icons from the Recycle Bin under the pointer, each drawn by the template that draws it on the desktop, and below each other as they will stand there. */
export function CarriedIcon({
  ref,
  shell,
  scope,
  carried: { ids, x, y },
  host,
}: {
  ref: Ref<HTMLDivElement>;
  shell: readonly TemplateNode[];
  scope: TemplateScope;
  carried: Carried;
  host: TemplateHost;
}) {
  const format = useFormat();
  const installed = useQuery({ ...getInstalledAppsOptions(), staleTime: 15_000 }).data?.installed;
  const links = useQuery({ ...getLinksOptions(), staleTime: 15_000 }).data?.links;
  const icons = useDesktopPreferences().preferences.workspace.desktopIcons;
  const [size] = useState(() => {
    const icon = document.querySelector('.theme-shell [data-icon]')?.getBoundingClientRect();
    const place = iconPlace();
    return { width: icon?.width || 75, height: icon?.height || 75, gap: (place && Number.parseFloat(getComputedStyle(place).rowGap)) || 0 };
  });
  const lists = listsOfIcons(shell);
  const removed = binRows(icons, installed, links);
  const nodesOf = (id: string) => {
    const from = lists.find(({ items }) => items === (id.startsWith('link:') ? 'links' : 'pinned')) ?? lists[0];
    const found = removed.find((row) => row.id === `bin:${id}`);
    if (!from || !found) return null;
    const row: WidgetRow = { ...found, id, ...scope.lists.apps?.find((app) => app.id === id) };
    return resolveTemplate([from], { ...scope, lists: { ...scope.lists, [from.items]: [row] } }, format);
  };
  const drawn: TemplateHost = {
    ...host,
    part: (node, children) =>
      node.name === 'desktop.icon' ? (
        <div
          part="desktop.icon"
          data-dragging="true"
          {...statusOf(node.row)}
          data-app={undefined}
          {...own(node.classes)}
          style={{ width: size.width, height: size.height, boxSizing: 'border-box' }}
        >
          {children}
        </div>
      ) : (
        host.part?.(node, children)
      ),
  };
  return (
    <div
      ref={ref}
      className="shell-dragged"
      aria-hidden="true"
      style={{ position: 'fixed', left: x - size.width / 2, top: y - 21, display: 'grid', gap: size.gap }}
    >
      {ids.map((id) => {
        const nodes = nodesOf(id);
        return nodes && <TemplateView key={id} nodes={nodes} host={drawn} />;
      })}
    </div>
  );
}
