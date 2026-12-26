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
import { statusOf, usesPart } from './shell-parts';

type Repeat = Extract<TemplateNode, { type: 'repeat' }>;
const listsOfIcons = (nodes: readonly TemplateNode[]): Repeat[] =>
  nodes.flatMap((node) =>
    node.type === 'repeat' && usesPart(node.children, 'desktop.icon') ? [node] : 'children' in node ? listsOfIcons(node.children) : [],
  );

/** An icon from the Recycle Bin under the pointer, drawn by the template that draws it on the desktop. */
export function CarriedIcon({
  ref,
  shell,
  scope,
  carried: { id, x, y },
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
    return { width: icon?.width || 75, height: icon?.height || 75 };
  });
  const lists = listsOfIcons(shell);
  const from = lists.find(({ items }) => items === (id.startsWith('link:') ? 'links' : 'pinned')) ?? lists[0];
  const removed = binRows(icons, installed, links).find((row) => row.id === `bin:${id}`);
  if (!from || !removed) return null;
  const row: WidgetRow = { ...removed, id, ...scope.lists.apps?.find((app) => app.id === id) };
  const nodes = resolveTemplate([from], { ...scope, lists: { ...scope.lists, [from.items]: [row] } }, format);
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
          style={{ ...size, boxSizing: 'border-box' }}
        >
          {children}
        </div>
      ) : (
        host.part?.(node, children)
      ),
  };
  return (
    <div ref={ref} className="shell-dragged" aria-hidden="true" style={{ position: 'fixed', left: x - size.width / 2, top: y - 21 }}>
      <TemplateView nodes={nodes} host={drawn} />
    </div>
  );
}
