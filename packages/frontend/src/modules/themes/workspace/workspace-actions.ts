import type { DesktopWindowBounds } from '@runtipi/common/schemas';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useRef } from 'react';
import { useOpenApps } from '@/desktop/app-launcher';
import { useAppWindowArea } from '@/desktop/app-window-area';
import { windowOrder } from '@/desktop/window-stack';
import type { WindowArea } from '@/desktop/window-geometry';
import type { ShellActions } from '@/modules/widgets/template-actions';
import { minimiseProgress, progressStack, showProgress, useProgressWindows } from '../progress/progress-store';
import { stackId, type PageWindow, type PageWorkspace } from './page-workspace';

const step = 26;
type Laid = Pick<PageWindow, 'key' | 'bounds'>;
export function cascade(windows: readonly Laid[], area: WindowArea): Map<string, DesktopWindowBounds> {
  return new Map(
    windows.map(({ key, bounds }, at) => {
      const width = Math.min(area.width, bounds?.width ?? Math.round(area.width * 0.7));
      const height = Math.min(area.height, bounds?.height ?? Math.round(area.height * 0.7));
      const steps = Math.max(1, Math.min(Math.floor((area.width - width) / step), Math.floor((area.height - height) / step)) + 1);
      const shift = (at % steps) * step;
      return [key, { x: area.x + shift, y: area.y + shift, width, height }];
    }),
  );
}
/** Equal strips over the whole space. With more windows than fit, they stand in several rows. */
export function tile(windows: readonly Laid[], area: WindowArea, down: boolean): Map<string, DesktopWindowBounds> {
  const smallest = down ? 300 : 420;
  const lines = Math.max(1, Math.min(windows.length, Math.floor((down ? area.height : area.width) / smallest)));
  const across = Math.ceil(windows.length / lines);
  return new Map(
    windows.map(({ key }, at) => {
      const line = Math.floor(at / across);
      const inLine = line === lines - 1 ? windows.length - across * line : across;
      const [columns, column, rows, row] = down ? [inLine, at % across, lines, line] : [lines, line, inLine, at % across];
      const [left, right] = [Math.round((area.width * column) / columns), Math.round((area.width * (column + 1)) / columns)];
      const [top, bottom] = [Math.round((area.height * row) / rows), Math.round((area.height * (row + 1)) / rows)];
      return [key, { x: area.x + left, y: area.y + top, width: right - left, height: bottom - top }];
    }),
  );
}

const readAgain = (client: QueryClient) => void client.invalidateQueries({ refetchType: 'active' });

/** What concerns every window at once. */
export function useWorkspaceActions(workspace: PageWorkspace, windows: readonly PageWindow[]): ShellActions {
  const client = useQueryClient();
  const { apps } = useOpenApps();
  const area = useAppWindowArea();
  const taken = useRef<string[]>([]);
  const operations = useProgressWindows();
  const now = useRef({ windows, apps, area, operations });
  now.current = { windows, apps, area, operations };
  const showDesktop = useCallback(() => {
    const { windows, apps, operations } = now.current;
    const all = [
      ...windows.map(({ key, minimised }) => ({
        id: key,
        minimised,
        hide: () => workspace.minimise(key),
        show: () => workspace.focus(key),
      })),
      ...apps.map(({ urn, visible, minimise, show }) => ({ id: `app:${urn}`, minimised: !visible, hide: minimise, show })),
      ...operations.map(({ id, minimised }) => ({
        id: progressStack(id),
        minimised,
        hide: () => minimiseProgress(id),
        show: () => showProgress(id),
      })),
    ];
    const open = all.filter(({ minimised }) => !minimised);
    const back = all.filter(({ id }) => taken.current.includes(id));
    taken.current = open.map(({ id }) => id);
    if (open.length) for (const { hide } of open) hide();
    else for (const { show } of back) show();
  }, [workspace]);
  return useMemo(() => {
    const lay = (arrange: (windows: readonly Laid[], area: WindowArea) => Map<string, DesktopWindowBounds>) => () => {
      const order = windowOrder();
      const open = now.current.windows
        .filter(({ minimised }) => !minimised)
        .sort((left, right) => order.indexOf(stackId(left.key)) - order.indexOf(stackId(right.key)));
      if (open.length) workspace.arrange(arrange(open, now.current.area));
    };
    return {
      'show-desktop': showDesktop,
      'cascade-windows': lay(cascade),
      'tile-windows-down': lay((windows, area) => tile(windows, area, true)),
      'tile-windows-across': lay((windows, area) => tile(windows, area, false)),
      refresh: () => {
        workspace.refresh();
        readAgain(client);
      },
    };
  }, [workspace, showDesktop, client]);
}

/** What concerns one window of Orbis. Only what it can do right now is there. */
export function windowActionsOf(
  { key, minimised, maximised }: Pick<PageWindow, 'key' | 'minimised' | 'maximised'>,
  workspace: PageWorkspace,
  { small, fixed, client }: { small: boolean; fixed: boolean; client: QueryClient },
): ShellActions {
  return {
    ...(!minimised && { 'minimise-window': () => workspace.minimise(key) }),
    ...(!maximised && !small && !fixed && !minimised && { 'maximise-window': () => workspace.maximise(key, true) }),
    ...((minimised || (maximised && !small)) && {
      'restore-window': () => (minimised ? workspace.focus(key) : workspace.maximise(key, false)),
    }),
    'close-window': () => void workspace.close(key),
    refresh: () => {
      workspace.refresh(key);
      readAgain(client);
    },
  };
}
