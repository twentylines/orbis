import { resolveTemplate } from '@runtipi/common/schemas/template-view';
import { appActions, type ActionName, type menuTemplates } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useTranslation } from 'react-i18next';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { useOpenedApps } from '@/desktop/app-launcher';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useTemplateActions, type ShellActions } from '@/modules/widgets/template-actions';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useFormat } from '../templates/page-arrangement';
import { appRow, useThemeScope } from '../templates/theme-scope';
import { SmallPictures } from './pictures';
import type { Part } from './shell-parts';

export type MenuName = (typeof menuTemplates)[number];
export type Menus = Partial<Record<MenuName, readonly TemplateNode[]>>;
/** One line of the taskbar, as far as its menu needs it. */
export type MenuWindow = { title: string; minimised: boolean; maximised: boolean; actions: ShellActions; app?: string | undefined };

export const appActionNames: Record<(typeof appActions)[number], string> = {
  'open-app': 'Open',
  'open-app-tab': 'Open in new tab',
  'open-app-beside': 'Open in split view',
  'open-app-full': 'Open full screen',
  'reload-app': 'Reload',
  'copy-app-address': 'Copy address',
  'app-details': 'Details',
  'app-settings': 'Settings',
  'app-logs': 'Logs',
  'app-backups': 'Backups',
  'start-app': 'Start',
  'stop-app': 'Stop',
  'restart-app': 'Restart',
  'update-app': 'Update',
  'pin-app': 'Pin',
  'unpin-app': 'Unpin',
  'uninstall-app': 'Uninstall',
};
const item = (action: ActionName, label: string, more: Partial<Extract<TemplateNode, { type: 'part' }>> = {}): TemplateNode => ({
  type: 'part',
  name: 'menu.item',
  action,
  children: [{ type: 'part', name: 'menu.item.label', children: [{ type: 'text', text: [label] }] }],
  ...more,
});
const line: TemplateNode = { type: 'part', name: 'menu.separator', children: [] };
const bold = { block: { kind: 'default' as const } };
const ofApp = (...names: (typeof appActions)[number][]) => names.map((name) => item(name, appActionNames[name]));
export const defaultMenus: Record<MenuName, readonly TemplateNode[]> = {
  'menu.app': [
    item('open-app', 'Open', bold),
    ...ofApp('open-app-tab', 'open-app-beside', 'open-app-full', 'reload-app', 'copy-app-address'),
    line,
    ...ofApp('start-app', 'stop-app', 'restart-app', 'update-app'),
    line,
    ...ofApp('pin-app', 'unpin-app', 'app-settings', 'app-logs', 'app-backups', 'uninstall-app'),
    line,
    ...ofApp('app-details'),
  ],
  'menu.desktop': [
    item('refresh', 'Refresh'),
    line,
    item('add-link', 'Add external link'),
    item('add-app', 'Add custom app'),
    line,
    item('open-page', 'Customise', { target: ['settings.customise'] }),
  ],
  'menu.taskbar': [
    item('cascade-windows', 'Cascade windows'),
    item('tile-windows-down', 'Tile windows below each other'),
    item('tile-windows-across', 'Tile windows beside each other'),
    item('show-desktop', 'Show the desktop'),
    line,
    item('open-page', 'Monitor', { target: ['monitor'] }),
  ],
  'menu.window': [
    item('restore-window', 'Restore'),
    item('minimise-window', 'Minimise'),
    item('maximise-window', 'Maximise'),
    line,
    item('close-window', 'Close', bold),
  ],
};

const actionsIn = (nodes: readonly TemplateNode[]): string[] =>
  nodes.flatMap((node) => ('children' in node ? [...(node.type === 'part' && node.action ? [node.action] : []), ...actionsIn(node.children)] : []));
/** What the theme left out follows at the end, so that no theme takes a function away. */
export function withEveryAction(nodes: readonly TemplateNode[]): readonly TemplateNode[] {
  const offered = new Set(actionsIn(nodes));
  const missing = appActions.filter((name) => !offered.has(name));
  return missing.length ? [...nodes, line, ...ofApp(...missing)] : nodes;
}

type Spot = { at: number; x: number; y: number; name: MenuName; app?: string; window?: string };
/** Somewhere the menu of the browser is the one that helps. */
const keeps = 'input, textarea, select, [contenteditable="true"], [contenteditable=""], iframe, [part~="menu"], [role="menu"], [role="dialog"]';
function spotOf(target: Element): Omit<Spot, 'at' | 'x' | 'y'> | null {
  if (target.closest(keeps)) return null;
  const app = target.closest<HTMLElement>('[data-app]')?.dataset.app;
  const task = target.closest<HTMLElement>('[data-task]')?.dataset.task;
  if (task) return { name: 'menu.window', window: task };
  if (app) return { name: 'menu.app', app };
  if (target.closest('[part~="window.title"]')) {
    const frame = target.closest<HTMLElement>('[data-window], [data-app-window]')?.dataset;
    const window = frame?.window ?? (frame?.appWindow && `app:${frame.appWindow}`);
    return window ? { name: 'menu.window', window } : null;
  }
  if (target.closest('[part~="window"], [part~="start.menu"], [part~="start.flyout"], [part~="popover"], [part~="notification"]')) return null;
  if (target.closest('[part~="taskbar"]')) return target.closest('button, a') ? null : { name: 'menu.taskbar' };
  return target.closest('[part~="desktop"]') && !target.closest('button, a') ? { name: 'menu.desktop' } : null;
}

export function RightClick({
  menus,
  host,
  windowOf,
}: {
  menus: Menus;
  host: Pick<TemplateHost, 'asset' | 'picture'>;
  windowOf: (id: string) => MenuWindow | undefined;
}) {
  const [spot, setSpot] = useState<Spot>();
  const before = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const open = (event: MouseEvent) => {
      if (event.defaultPrevented || event.shiftKey || !(event.target instanceof Element)) return;
      const words = window.getSelection();
      if (words && !words.isCollapsed && words.containsNode(event.target, true)) return;
      const found = spotOf(event.target);
      if (!found) return;
      event.preventDefault();
      before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const box = event.target.getBoundingClientRect();
      // The menu key has no place of its own in some browsers.
      const [x, y] = event.clientX || event.clientY ? [event.clientX, event.clientY] : [box.left + box.width / 2, box.top + box.height / 2];
      setSpot({ ...found, at: event.timeStamp, x, y });
    };
    document.addEventListener('contextmenu', open);
    return () => document.removeEventListener('contextmenu', open);
  }, []);
  if (!spot) return null;
  const window_ = spot.window === undefined ? undefined : windowOf(spot.window);
  if (spot.name === 'menu.window' && !window_) return null;
  const shown = { spot, host, window: window_, before, close: () => setSpot(undefined) };
  const nodes = menus[spot.name];
  const plain = <OpenMenu {...shown} nodes={defaultMenus[spot.name]} />;
  if (!nodes) return <div key={spot.at}>{plain}</div>;
  return (
    <ErrorBoundary key={spot.at} fallback={plain} onError={(error) => console.error('A menu of this theme broke, so Orbis draws its own.', error)}>
      <OpenMenu {...shown} nodes={nodes} />
    </ErrorBoundary>
  );
}

function OpenMenu({
  spot,
  nodes,
  host,
  window: about,
  before,
  close,
}: {
  spot: Spot;
  nodes: readonly TemplateNode[];
  host: Pick<TemplateHost, 'asset' | 'picture'>;
  window: MenuWindow | undefined;
  before: { current: HTMLElement | null };
  close: () => void;
}) {
  const { t } = useTranslation();
  const opened = useOpenedApps();
  const { pinnedApps } = useDesktopPreferences().preferences.workspace;
  const urn = spot.app ?? about?.app;
  const found = useQuery({ ...getInstalledAppsOptions(), enabled: Boolean(urn), staleTime: 15_000 }).data?.installed.find(
    ({ info }) => info.urn === urn,
  );
  const row: WidgetRow | undefined = found && appRow(found, { t, opened, pinned: pinnedApps });
  const { press } = useTemplateActions(about?.actions);
  const every = spot.name === 'menu.app' ? withEveryAction(nodes) : nodes;
  const openable = Boolean(urn && press({ action: 'open-app-tab', target: urn }));
  const scope = useThemeScope(every, {
    values: {
      ...(about && { 'window.title': about.title, 'window.minimised': about.minimised, 'window.maximised': about.maximised }),
      ...(row && {
        'app.title': row.title,
        'app.icon': row.icon,
        'app.status': row.status,
        'app.category': row.category,
        'app.version': row.version,
        'app.running': row.running,
        'app.stopped': row.status === 'stopped',
        'app.update': row.update,
        'app.pinned': row.pinned,
        'app.openable': openable,
      }),
    },
  });
  const format = useFormat();
  const ran = useRef(false);
  const run = ({ press: action }: Part) => {
    if (!action) return undefined;
    const target = action.target ?? (spot.name === 'menu.app' ? spot.app : undefined);
    const done = press({ action: action.action, ...(target && { target }) });
    return (
      done &&
      (() => {
        ran.current = true;
        done();
      })
    );
  };
  const menuHost: TemplateHost = {
    ...host,
    press,
    part: (node, children) => {
      if (node.name === 'menu.separator') return <Menu.Separator part="menu.separator" className="dropdown-divider" {...own(node.classes)} />;
      if (node.name !== 'menu.item') return undefined;
      const inner = node.children.find((child) => child.type === 'part' && child.name === 'menu');
      const marks = {
        part: 'menu.item',
        className: 'dropdown-item orbis-menu-item cursor-pointer',
        'data-kind': node.block?.kind,
        ...own(node.classes),
      };
      const off = node.block?.off === true;
      if (inner && 'children' in inner)
        return (
          <Menu.Sub>
            <Menu.SubTrigger {...marks} disabled={off}>
              <TemplateView nodes={node.children.filter((child) => child !== inner)} host={menuHost} />
            </Menu.SubTrigger>
            <Menu.Portal>
              <Menu.SubContent part="menu" className="orbis-dropdown-menu d-block" {...('classes' in inner ? own(inner.classes) : {})}>
                <TemplateView nodes={inner.children} host={menuHost} />
              </Menu.SubContent>
            </Menu.Portal>
          </Menu.Sub>
        );
      const act = run(node);
      if (!act && !off) return null;
      const ticked = node.block?.checked;
      const shared = { ...marks, disabled: off || !act, onSelect: () => act?.() };
      return ticked === undefined ? (
        <Menu.Item {...shared} data-destructive={node.press?.action === 'uninstall-app' || undefined}>
          {children}
        </Menu.Item>
      ) : (
        <Menu.CheckboxItem {...shared} checked={ticked}>
          {children}
        </Menu.CheckboxItem>
      );
    },
  };
  const lines: ReactNode = <TemplateView nodes={resolveTemplate(every, scope, format)} host={menuHost} />;
  return (
    <DropdownMenu open onOpenChange={(open) => (open ? undefined : close())}>
      <DropdownMenuTrigger asChild>
        <span className="right-click-spot" style={{ left: spot.x, top: spot.y }} aria-hidden="true" tabIndex={-1} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        sideOffset={0}
        className="right-click-menu"
        data-menu={spot.name}
        aria-label={spot.name === 'menu.app' ? String(row?.title ?? 'App') : (about?.title ?? 'Orbis')}
        onContextMenu={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!ran.current && before.current?.isConnected) before.current.focus({ preventScroll: true });
        }}
      >
        <SmallPictures>{lines}</SmallPictures>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
