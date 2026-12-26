import { resolveTemplate } from '@runtipi/common/schemas/template-view';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { useQueryClient } from '@tanstack/react-query';
import { IconLogout } from '@tabler/icons-react';
import { useContext, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { MinimizedApps, useOpenApps, type OpenApp } from '@/desktop/app-launcher';
import { useAppWindowArea } from '@/desktop/app-window-area';
import { ClusterConnection, ClusterSwitcher } from '@/desktop/cluster';
import { CommandSearch } from '@/desktop/command-search';
import { DesktopTaskLink } from '@/desktop/desktop-task-link';
import { TrayFormContext } from '@/desktop/tray-form';
import { useTopWindow } from '@/desktop/window-stack';
import { AskAppContext, ShellActionsContext, useTemplateActions } from '@/modules/widgets/template-actions';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useFormat } from '../templates/page-arrangement';
import { useDesktopIcons, type DesktopIconsHere } from './desktop-icons-here';
import { CarriedIcon } from './carried-icon';
import { binIcon, useBinDrag, useIconDrag } from './icon-drag';
import { DesktopWidgets } from './desktop-widgets';
import { orderIcons, useIconOrder } from './icon-order';
import { useThemeScope } from '../templates/theme-scope';
import { useLook } from '../active-look';
import { taskAppName } from '../progress/progress-windows';
import { progressTitle } from '../progress/progress-view';
import { minimiseProgress, progressStack, showProgress, toggleProgress, useProgressWindows } from '../progress/progress-store';
import { windowActionsOf } from '../workspace/workspace-actions';
import { stackId, windowName, type PageWindow, type PageWorkspace } from '../workspace/page-workspace';
import { ClockButton } from './clock-calendar';
import { createPictures, SmallPictures, type Icons } from './pictures';
import { iconIdOf, pressOf, StartItem, statusOf, usesPart, usesSlot, type Part } from './shell-parts';
import { RightClick, type Menus, type MenuWindow } from './right-click';
import { SearchField, SearchKeys, useSearchRows } from './shell-search';
import { defaultStart, StartMenu } from './start-menu';
import { useMessagePlace } from './use-message-place';
import { useCalls } from '../workspace/attention';
import { placeName } from '../workspace/page-names';
import { useTaskGroups } from './task-groups';
import './shell.css';

export type ShellProps = { workspace: PageWorkspace; windows: readonly PageWindow[]; ending: boolean };
type Task = {
  id: string;
  title: string;
  icon: string;
  /** What it belongs to: a page, or the app itself. */
  program: string;
  active: boolean;
  minimised: boolean;
  calls: boolean;
  app?: OpenApp;
  press: () => void;
};

const usesAction = (nodes: readonly TemplateNode[], ...names: string[]): boolean =>
  nodes.some((node) => (node.type === 'part' && names.includes(node.action ?? '')) || ('children' in node && usesAction(node.children, ...names)));
/** Pages and apps in the order they were opened. */
function useTasks(workspace: PageWorkspace, windows: readonly PageWindow[]): Task[] {
  const { apps } = useOpenApps();
  const top = useTopWindow();
  const calls = useCalls(top);
  const seen = useRef(new Map<string, number>());
  const count = useRef(0);
  const client = useQueryClient();
  const operations = useProgressWindows();
  return useMemo(() => {
    const tasks: Task[] = [
      ...windows.map(
        ({ key, title, page, category, minimised }): Task => ({
          id: `window:${stackId(key)}`,
          title,
          icon: category ? `${page}.${category}` : `page.${page}`,
          program: page,
          active: top === stackId(key),
          calls: calls.has(stackId(key)),
          minimised,
          press: () => workspace.toggle(key),
        }),
      ),
      ...apps.map((app): Task => {
        const active = app.visible && top === `app:${app.urn}`;
        const press = active ? app.minimise : app.show;
        return {
          id: `window:app:${app.urn}`,
          title: app.name,
          icon: app.urn,
          program: app.urn,
          active,
          minimised: !app.visible,
          calls: calls.has(`app:${app.urn}`),
          app,
          press,
        };
      }),
      ...operations.map(({ id, task, minimised }): Task => {
        const stack = progressStack(id);
        return {
          id: `window:${stack}`,
          title: progressTitle(task, taskAppName(client, task)),
          icon: task.appUrn,
          program: stack,
          active: top === stack,
          calls: calls.has(stack),
          minimised,
          press: () => toggleProgress(id),
        };
      }),
    ];
    const known = new Map(tasks.map(({ id }) => [id, seen.current.get(id) ?? ++count.current]));
    seen.current = known;
    return tasks.sort((left, right) => (known.get(left.id) ?? 0) - (known.get(right.id) ?? 0));
  }, [windows, apps, operations, client, top, calls, workspace]);
}

function TaskGroup({
  node,
  tasks,
  picture,
  children,
}: {
  node: Part;
  tasks: readonly Task[];
  picture: TemplateHost['picture'];
  children: ReactNode;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          part="taskbar.task"
          className="shell-control"
          aria-label={`${node.row?.title}, ${tasks.length} windows`}
          data-group
          data-tasks={tasks.map(({ id }) => id.slice('window:'.length)).join(' ')}
          data-active={tasks.some(({ active }) => active)}
          data-minimised={tasks.every(({ minimised }) => minimised) || undefined}
          data-flash={tasks.some(({ calls }) => calls) || undefined}
          {...own(node.classes)}
        >
          <SmallPictures>{children}</SmallPictures>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {tasks.map(({ id, title, icon, active, press }) => (
          <DropdownMenuItem key={id} onSelect={() => (active ? undefined : press())}>
            <span part="menu.item.icon" aria-hidden="true">
              <SmallPictures>{picture?.(icon, '', [])}</SmallPictures>
            </span>
            <span part="menu.item.label">{title}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DesktopIcon({
  node,
  twice,
  open,
  icons,
  children,
}: {
  node: Part;
  twice: boolean;
  open: () => void;
  icons: DesktopIconsHere;
  children: ReactNode;
}) {
  const [chosen, setChosen] = useState(false);
  const touched = useRef(false);
  const id = iconIdOf(node);
  const removable = Boolean(id && !id.startsWith('page:'));
  const { start, dragged } = useIconDrag({ id, movable: icons.movable, removable, hold: icons.scrolls, over: icons.hover, drop: icons.drop });
  return (
    <button
      type="button"
      part="desktop.icon"
      className="shell-control"
      data-icon={id}
      data-state={chosen || (icons.hovered && id === binIcon) ? 'active' : undefined}
      style={icons.styleOf(id)}
      {...statusOf(node.row)}
      {...own(node.classes)}
      onPointerDown={(event) => {
        touched.current = event.pointerType === 'touch';
        if (twice && event.button === 2) setChosen(true);
        start(event);
      }}
      onBlur={() => setChosen(false)}
      onKeyDown={(event) => {
        if (event.key !== 'Delete' || !id || !icons.movable) return;
        event.preventDefault();
        icons.remove(id);
      }}
      onClick={({ detail }) => {
        if (dragged()) setChosen(twice);
        else if (!twice || touched.current || detail === 0) open();
        else setChosen(true);
      }}
      onDoubleClick={() => {
        if (twice && !touched.current) open();
      }}
    >
      {children}
    </button>
  );
}

function Switcher({ node, tasks, children }: { node: Part; tasks: readonly Task[]; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          part="taskbar.switcher"
          className="shell-control"
          aria-label={`Open windows, ${tasks.length}`}
          disabled={!tasks.length}
          {...own(node.classes)}
        >
          {children}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {tasks.map(({ id, title, active, press }) => (
          <DropdownMenuItem key={id} onSelect={() => (active ? undefined : press())}>
            {title}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TrayControls({
  listed,
  logOut,
  icons,
  asset,
}: {
  listed: boolean;
  logOut?: (() => void) | undefined;
  icons: Icons;
  asset: TemplateHost['asset'];
}) {
  const form = useMemo(() => {
    const picture = (name: string, fallback: ReactNode) => {
      const address = icons[name] && asset(icons[name].small);
      return address ? <img src={address} alt="" draggable={false} /> : fallback;
    };
    return { picture };
  }, [icons, asset]);
  return (
    <TrayFormContext value={form}>
      {listed ? null : <MinimizedApps />}
      <DesktopTaskLink />
      <ClusterConnection />
      <ClusterSwitcher />
      {logOut ? (
        <button type="button" part="tray.item" data-tray="leave" className="shell-control" aria-label="Log out" onClick={logOut}>
          <span part="tray.item.icon">{form.picture('log-out', <IconLogout stroke={1.75} aria-hidden="true" />)}</span>
        </button>
      ) : null}
    </TrayFormContext>
  );
}

/** Turns shell.html and start.html into the workspace around the windows. The windows themselves never stand inside it, so a template that breaks takes nothing with it. */
/** The lists that a template shows as icons on the desktop. */
const iconLists = (nodes: readonly TemplateNode[]): string[] =>
  nodes.flatMap((node) =>
    node.type === 'repeat' && usesPart(node.children, 'desktop.icon') ? [node.items] : 'children' in node ? iconLists(node.children) : [],
  );

const opensBin = (nodes: readonly TemplateNode[]): boolean =>
  nodes.some(
    (node) =>
      (node.type === 'part' && node.name === 'desktop.icon' && node.action === 'open-page' && node.target?.join('') === 'bin') ||
      ('children' in node && opensBin(node.children)),
  );

export function createThemeShell({
  shell,
  start = defaultStart,
  asset,
  icons,
  twice,
  corner = false,
  grouped = false,
  menus = {},
}: {
  shell: readonly TemplateNode[];
  start?: readonly TemplateNode[] | undefined;
  asset: TemplateHost['asset'];
  icons: Icons;
  /** Icons on the desktop open with two clicks. */
  twice: boolean;
  /** Messages come up at the tray. */
  corner?: boolean;
  /** Windows of one page share a button once the bar is full. */
  grouped?: boolean;
  menus?: Menus | undefined;
}): ComponentType<ShellProps> {
  const picture = createPictures(icons, asset);
  const onDesktop = iconLists(shell).filter((name) => name !== 'pages');
  const hasBin = opensBin(shell);
  const hasWidgets = usesSlot(shell, 'widgets');
  const hasIcons = usesPart(shell, 'desktop.icons');
  const listsWindows = usesPart(shell, 'taskbar.task');
  const hasStart = usesPart(shell, 'taskbar.start');
  const hasSwitcher = usesPart(shell, 'taskbar.switcher');
  const endsSession = usesAction(hasStart ? [...shell, ...start] : shell, 'log-out', 'power');

  return function ThemeShell({ workspace, windows, ending }) {
    const tasks = useTasks(workspace, windows);
    const { place } = useOpenApps();
    const area = useAppWindowArea();
    const small = area.width < 760;
    const [open, setOpen] = useState(false);
    const starter = useRef<HTMLButtonElement>(null);
    const messages = useRef<HTMLDivElement>(null);
    useMessagePlace(messages, corner, area);
    const outer = useContext(ShellActionsContext);
    const look = useLook();
    const looks = look?.theme?.windows ?? {};
    const client = useQueryClient();
    const search = useSearchRows();
    const frame = useRef<HTMLDivElement | null>(null);
    const row = useTaskGroups(tasks, area.width, frame, grouped && !(small && hasSwitcher));
    const groups = new Map<string, Task[]>();
    const windowRows = row.map((entry): WidgetRow => {
      if (!Array.isArray(entry)) return { id: entry.id, title: entry.title, icon: entry.icon };
      const [first] = entry;
      const program = first?.program ?? '';
      groups.set(`group:${program}`, entry);
      return { id: `group:${program}`, title: placeName(looks, program), icon: `page.${program}`, count: entry.length };
    });
    const given = {
      lists: { windows: windowRows, results: search.rows },
    };
    const plain = useThemeScope(shell, given);
    const order = useIconOrder();
    const ask = useContext(AskAppContext);
    const deskActions = useMemo(() => (hasWidgets && ask ? { ...outer, 'add-widget': () => ask({ kind: 'add-widget' }) } : outer), [outer, ask]);
    const { press, discard, takeBack, question } = useTemplateActions(deskActions);
    const { carried, copy } = useBinDrag(hasBin, takeBack);
    const remove = (id: string) => press({ action: 'delete-icon', target: id })?.();
    const desktop = useDesktopIcons({
      on: hasBin,
      lists: plain.lists,
      small,
      scrolls: small && hasWidgets,
      area,
      sorted: order !== 'default',
      discard,
      remove,
    });
    const scope = {
      ...plain,
      lists: { ...plain.lists, ...Object.fromEntries(onDesktop.map((name) => [name, orderIcons(desktop.rows(name), order)])) },
    };
    const format = useFormat();
    const byId = new Map(tasks.map((task) => [task.id, task]));
    // The windows stand elsewhere now.
    useLayoutEffect(() => {
      window.dispatchEvent(new Event('resize'));
    }, []);

    const windowOf = (id: string): MenuWindow | undefined => {
      const task = byId.get(`window:${id}`);
      if (!task) return undefined;
      const { title, minimised, app } = task;
      if (app)
        return {
          title,
          minimised,
          maximised: app.maximised,
          app: app.urn,
          actions: {
            ...outer,
            ...(!minimised && { 'minimise-window': app.minimise }),
            ...(!minimised && !app.maximised && { 'maximise-window': () => app.maximise(true) }),
            ...((minimised || app.maximised) && { 'restore-window': () => (minimised ? app.show() : app.maximise(false)) }),
            'close-window': app.close,
            refresh: app.reload,
          },
        };
      if (id.startsWith('task:'))
        return {
          title,
          minimised,
          maximised: false,
          actions: {
            ...outer,
            ...(minimised ? { 'restore-window': () => showProgress(id.slice(5)) } : { 'minimise-window': () => minimiseProgress(id.slice(5)) }),
          },
        };
      const item = windows.find(({ key }) => stackId(key) === id);
      if (!item) return undefined;
      const fixed = Boolean(looks[windowName(item)]?.fixed);
      return { title, minimised, maximised: item.maximised, actions: { ...outer, ...windowActionsOf(item, workspace, { small, fixed, client }) } };
    };

    const host: TemplateHost = {
      asset,
      picture,
      press,
      slot: ({ name }) => {
        if (name === 'windows') return <div className="page-window-area shell-windows" data-window-area id="desktop-content" />;
        if (name === 'widgets') return small && hasIcons ? null : <DesktopWidgets column={small} />;
        if (name === 'messages') return <div ref={messages} className="shell-messages" />;
        if (name === 'tray')
          return <TrayControls icons={icons} asset={asset} listed={listsWindows} logOut={endsSession ? undefined : outer['log-out']} />;
        return null;
      },
      part: (node, children) => {
        const shared = { type: 'button' as const, part: node.name, className: 'shell-control', ...own(node.classes) };
        switch (node.name) {
          case 'desktop.icon': {
            const press = pressOf(node, host);
            return press ? (
              <DesktopIcon node={node} twice={twice} open={press} icons={desktop}>
                {children}
              </DesktopIcon>
            ) : null;
          }
          case 'desktop.icons':
            return small && hasWidgets ? (
              <div className="shell-desktop">
                <div part="desktop.icons" {...own(node.classes)}>
                  {children}
                </div>
                <DesktopWidgets column />
              </div>
            ) : undefined;
          case 'start.item':
            return (
              <StartItem node={node} open={pressOf(node, host)}>
                {children}
              </StartItem>
            );
          case 'taskbar.start':
            return (
              <button
                {...shared}
                ref={starter}
                aria-label={node.children.length ? undefined : 'Start'}
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
              >
                {children}
              </button>
            );
          case 'tray.clock':
            return <ClockButton {...own(node.classes)}>{children}</ClockButton>;
          case 'taskbar.tasks':
            return small && hasSwitcher ? null : undefined;
          case 'taskbar.task': {
            const group = groups.get(String(node.row?.id));
            if (group)
              return (
                <TaskGroup node={node} tasks={group} picture={picture}>
                  {children}
                </TaskGroup>
              );
            const task = byId.get(String(node.row?.id));
            if (!task || (small && hasSwitcher)) return null;
            return (
              <button
                {...shared}
                data-task={task.id.slice('window:'.length)}
                data-active={task.active}
                data-minimised={task.minimised || undefined}
                data-flash={task.calls || undefined}
                data-minimized-app={task.app && task.minimised ? task.app.urn : undefined}
                aria-pressed={task.active}
                onClick={task.press}
              >
                <SmallPictures>{children}</SmallPictures>
              </button>
            );
          }
          case 'taskbar.switcher':
            return small ? (
              <Switcher node={node} tasks={tasks}>
                {children}
              </Switcher>
            ) : null;
          case 'taskbar.switcher.count':
            return (
              <span part="taskbar.switcher.count" {...own(node.classes)}>
                {tasks.length}
              </span>
            );
          case 'search.field':
            return <SearchField search={search} classes={node.classes} open={(row) => pressOf({ ...node, press: undefined, row }, host)?.()} />;
          case 'button':
            return node.press && !press(node.press) ? null : undefined;
          default:
            return undefined;
        }
      },
    };
    return (
      <>
        <div
          ref={(element) => {
            frame.current = element;
            if (listsWindows) place(element);
          }}
          className="theme-shell"
          inert={ending}
          style={
            {
              '--shell-left': `${area.x}px`,
              '--shell-top': `${area.y}px`,
              '--shell-width': `${area.width}px`,
              '--shell-height': `${area.height}px`,
            } as React.CSSProperties
          }
        >
          <TemplateView nodes={resolveTemplate(shell, scope, format)} host={host} />
          {carried ? <CarriedIcon ref={copy} shell={shell} scope={plain} carried={carried} host={host} /> : null}
        </div>
        {hasStart && open ? <StartMenu nodes={start} trigger={starter} asset={asset} picture={picture} close={() => setOpen(false)} /> : null}
        <div className="shell-search-place" data-search-place inert>
          {look?.theme?.pages.search ? <SearchKeys open={() => workspace.openPage('search')} /> : <CommandSearch />}
        </div>
        <RightClick menus={menus} host={host} windowOf={windowOf} actions={deskActions} />
        {question}
      </>
    );
  };
}
