import { resolveTemplate } from '@runtipi/common/schemas/template-view';
import { appActions } from '@runtipi/common/schemas/theme/basics';
import type { ActionName } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useTranslation } from 'react-i18next';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { workingApps } from '@/desktop/app-task';
import { useTasks } from '@/desktop/tasks';
import { useOpenedApps } from '@/desktop/app-launcher';
import { appsOnDesktop } from '@/desktop/desktop-icons';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useTemplateActions, type ShellActions } from '@/modules/widgets/template-actions';
import { TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useFormat } from '../templates/page-arrangement';
import { appRow, usePairedRows, useThemeScope } from '../templates/theme-scope';
import { useWidgetMenu } from './desk-widgets-here';
import { binIcon, chosenWith } from './icon-drag';
import { canGo, type IconSelection } from './icon-selection';
import { watchLongPress } from './long-press';
import { drawMenuPart } from './menu-lines';
import { SmallPictures } from './pictures';
import { spotOf, targetOf, type Found, type MenuName } from './right-click-spots';
import { pressOf, type Part } from './shell-parts';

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
    item('sort-icons', 'Sort icons by name', { target: ['name'] }),
    item('sort-icons', 'Sort icons by type', { target: ['type'] }),
    item('sort-icons', 'Order icons as pinned', { target: ['default'] }),
    line,
    item('add-widget', 'Add widget…'),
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
  'menu.icon': [
    item('open-icon', 'Open', bold),
    item('restore-icon', 'Restore'),
    item('delete-icon', 'Delete'),
    item('empty-bin', 'Empty Recycle Bin'),
  ],
  'menu.widget': [
    item('size-widget', 'Small', { target: ['small'] }),
    item('size-widget', 'Medium', { target: ['medium'] }),
    item('size-widget', 'Large', { target: ['large'] }),
    line,
    item('refresh-widget', 'Refresh'),
    item('remove-widget', 'Remove'),
  ],
};

const actionsIn = (nodes: readonly TemplateNode[]): string[] =>
  nodes.flatMap((node) => ('children' in node ? [...(node.type === 'part' && node.action ? [node.action] : []), ...actionsIn(node.children)] : []));
/** They do the same for the icon alone, in a look with a Recycle Bin. */
const insteadOf: Partial<Record<string, ActionName>> = { 'pin-app': 'show-icon', 'unpin-app': 'delete-icon' };
/** What the theme left out follows at the end, so that no theme takes a function away. */
export function withEveryAction(nodes: readonly TemplateNode[]): readonly TemplateNode[] {
  const offered = new Set(actionsIn(nodes));
  const missing = appActions.filter((name) => !offered.has(name) && !offered.has(insteadOf[name] ?? name));
  return missing.length ? [...nodes, line, ...ofApp(...missing)] : nodes;
}

type Spot = Found & { at: number; x: number; y: number };
export function RightClick({
  menus,
  host,
  windowOf,
  actions,
  selection,
  hasBin = false,
}: {
  menus: Menus;
  host: Pick<TemplateHost, 'asset' | 'picture'>;
  windowOf: (id: string) => MenuWindow | undefined;
  /** What the desktop itself can do. */
  actions?: ShellActions | undefined;
  selection?: IconSelection | undefined;
  hasBin?: boolean;
}) {
  const [spot, setSpot] = useState<Spot>();
  const before = useRef<HTMLElement | null>(null);
  const newest = useRef(0);
  const several = useEffectEvent((found: Found, target: Element): Found => {
    const entry = target.closest<HTMLElement>('[data-pick], [data-removed]');
    if (!entry) return found;
    const pick = entry.dataset.pick;
    const icons = pick === undefined ? chosenWith(entry) : (selection?.group(pick) ?? []);
    if (icons.length > 1)
      return { name: 'menu.icon', icon: found.icon ?? '', icons, title: `${icons.length} icons`, ...(!pick && { removed: true }) };
    if (pick !== undefined) selection?.set([pick]);
    return found;
  });
  useEffect(() => {
    const open = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const target = targetOf(event);
      const found = target && spotOf(target);
      if (found === undefined) return;
      event.preventDefault();
      if (!target || !found) return;
      before.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      newest.current = event.timeStamp;
      const box = target.getBoundingClientRect();
      // The menu key has no place of its own in some browsers.
      const [x, y] = event.clientX || event.clientY ? [event.clientX, event.clientY] : [box.left + box.width / 2, box.top + box.height / 2];
      setSpot({ ...several(found, target), at: event.timeStamp, x, y });
    };
    document.addEventListener('contextmenu', open);
    const stop = watchLongPress((target) => Boolean(spotOf(target)));
    return () => {
      stop();
      document.removeEventListener('contextmenu', open);
    };
  }, []);
  if (!spot) return null;
  const window_ = spot.window === undefined ? undefined : windowOf(spot.window);
  if (spot.name === 'menu.window' && !window_) return null;
  const shown = { spot, host, actions, selection, hasBin, window: window_, before, newest, close: () => setSpot(undefined) };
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
  actions,
  selection,
  hasBin,
  window: about,
  before,
  newest,
  close,
}: {
  spot: Spot;
  nodes: readonly TemplateNode[];
  host: Pick<TemplateHost, 'asset' | 'picture'>;
  actions: ShellActions | undefined;
  selection: IconSelection | undefined;
  hasBin: boolean;
  window: MenuWindow | undefined;
  before: { current: HTMLElement | null };
  newest: { current: number };
  close: () => void;
}) {
  const { t } = useTranslation();
  const opened = useOpenedApps();
  const { pinnedApps, desktopIcons } = useDesktopPreferences().preferences.workspace;
  const urn = spot.app ?? about?.app;
  const installed = useQuery({ ...getInstalledAppsOptions(), enabled: Boolean(urn), staleTime: 15_000 }).data?.installed;
  const found = installed?.find(({ info }) => info.urn === urn);
  const tasks = useTasks(Boolean(urn)).data?.tasks;
  const paired = usePairedRows(Boolean(urn?.includes('/')), opened, pinnedApps, tasks);
  const row: WidgetRow | undefined = found
    ? appRow(found, { t, opened, pinned: pinnedApps, task: workingApps(tasks).get(found.info.urn) })
    : paired.find(({ id }) => id === `app:${urn}`);
  const { press, ticked } = useTemplateActions(about?.actions ?? actions);
  const widget = useWidgetMenu(spot.widget);
  const { icons } = spot;
  const allGo = Boolean(icons?.every(canGo) && (hasBin || spot.removed));
  /** Only what makes sense for all of them. */
  const runAll = (action: string, all: string[]) => {
    if (action === 'open-icon' && !spot.removed) return () => selection?.open(all);
    return allGo && action === (spot.removed ? 'restore-icon' : 'delete-icon') ? press({ action, target: all.join(' ') }) : undefined;
  };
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
        'app.busy': row.busy === true,
        'app.step': row.step,
        'app.percent': row.percent,
        'app.pinned': row.pinned,
        'app.openable': openable,
        'app.desktop': appsOnDesktop(desktopIcons, installed ?? [], pinnedApps).includes(urn ?? ''),
        'app.here': spot.icon !== undefined,
      }),
      ...(spot.name === 'menu.icon' && {
        'icon.title': spot.title,
        'icon.count': icons?.length ?? 1,
        'icon.removed': spot.removed === true,
        'icon.bin': !icons && spot.icon === binIcon,
        'icon.fixed': icons ? !allGo : spot.icon?.startsWith('page:') === true,
      }),
      ...(spot.name === 'menu.widget' && { 'widget.title': widget.title ?? spot.title, 'widget.sizes': widget.sizes }),
    },
  });
  const format = useFormat();
  const ran = useRef(false);
  const run = ({ press: action }: Part) => {
    if (!action) return undefined;
    const aboutIcon = action.action.endsWith('-icon') && (spot.icon ?? (spot.app && `app:${spot.app}`));
    const target = action.target ?? (aboutIcon || (spot.name === 'menu.app' ? spot.app : undefined));
    const alone = () => {
      if (action.action !== 'open-icon') return press({ action: action.action, ...(target && { target }) });
      return spot.removed ? undefined : pressOf({ row: { id: spot.icon ?? '' } }, { press });
    };
    const done = icons ? runAll(action.action, icons) : (spot.widget && widget.run(action)) || alone();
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
    part: (node, children) =>
      drawMenuPart(node, children, menuHost, (line) => ({
        run: run(line),
        grey: !icons && line.press?.action === 'empty-bin',
        ticked: line.press && (widget.ticked(line.press) ?? ticked(line.press)),
      })),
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
        aria-label={spot.name === 'menu.app' ? String(row?.title ?? 'App') : (about?.title ?? spot.title ?? 'Orbis')}
        onContextMenu={(event) => event.preventDefault()}
        onPointerUpCapture={(event) => {
          // Where the menu opens while the button is still down, letting go must not choose the line that appeared under it.
          if (event.button === 2 && Math.hypot(event.clientX - spot.x, event.clientY - spot.y) < 6) event.stopPropagation();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // The menu that replaced this one has the keyboard now.
          if (!ran.current && newest.current === spot.at && before.current?.isConnected) before.current.focus({ preventScroll: true });
        }}
      >
        <SmallPictures>{lines}</SmallPictures>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
