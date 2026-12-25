import { resolveTemplate } from '@runtipi/common/schemas/template-view';
import type { WindowBar } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { IconArrowLeft, IconArrowRight, IconRefresh, type Icon as Drawing } from '@tabler/icons-react';
import { useCallback, useContext, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/DropdownMenu/DropdownMenu';
import { useDesktopPreferences } from '@/desktop/preferences';
import { topWindow } from '@/desktop/window-stack';
import { ShellActionsContext, useTemplateActions } from '@/modules/widgets/template-actions';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useFormat } from '../templates/page-arrangement';
import { useThemeScope } from '../templates/theme-scope';
import { pageCategories, pageDetails, pageIds } from '../workspace/page-registry';
import { stackId, type PageWindow } from '../workspace/page-workspace';
import { BodyPlace, WindowButtons, WindowName, type FrameProps } from '../workspace/window-parts';
import { createPictures, SmallPictures, type Icons } from './pictures';
import { usesPart, usesSlot } from './shell-parts';
import './shell.css';

/** Where the page of a window is, and what it is doing. */
function useWindowPage({ handle, page }: PageWindow) {
  const state = useSyncExternalStore(
    useCallback((listener: () => void) => handle.router.subscribe(listener), [handle]),
    () => handle.router.state,
  );
  const categories = pageCategories[page];
  const current = categories?.current(state.location);
  const category = current ? categories?.list.find(({ id }) => id === current) : undefined;
  return {
    address: [pageDetails(page)?.label ?? page, ...(category ? [category.label] : [])].join(' › '),
    icon: category ? `${page}.${category.id}` : `page.${page}`,
    loading: state.navigation.state !== 'idle' || state.revalidation === 'loading',
    back: handle.keyAt(-1) === undefined ? undefined : () => void handle.router.navigate(-1),
    forward: handle.keyAt(1) === undefined ? undefined : () => void handle.router.navigate(1),
    refresh: () => void handle.router.revalidate(),
  };
}
type Page = ReturnType<typeof useWindowPage>;
type Line = { label: string; run?: (() => void) | undefined } | null;

function Menu({ name, lines, inFront }: { name: string; lines: Line[]; inFront: () => boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" part="menubar.item" className="shell-control">
          {name}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        onCloseAutoFocus={(event) => {
          // The keyboard would take this window in front of the one that was just opened.
          if (!inFront()) event.preventDefault();
        }}
      >
        {lines.map((line, at) =>
          line ? (
            <DropdownMenuItem key={line.label} disabled={!line.run} onSelect={() => line.run?.()}>
              {line.label}
            </DropdownMenuItem>
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: A line has nothing else to tell it apart.
            <DropdownMenuSeparator key={at} />
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Menus({ item, workspace, maximised, small, look, page }: FrameProps & { page: Page }) {
  const desktop = useContext(ShellActionsContext)['show-desktop'];
  const line = (label: string, run: (() => void) | undefined): Line => ({ label, run });
  const inFront = () => topWindow() === stackId(item.key);
  return (
    <>
      <Menu name="Page" inFront={inFront} lines={[line('Refresh', page.refresh), null, line('Close', () => void workspace.close(item.key))]} />
      <Menu
        name="Go"
        inFront={inFront}
        lines={[
          line('Back', page.back),
          line('Forward', page.forward),
          null,
          ...pageIds.map((id) => line(pageDetails(id)?.label ?? id, () => workspace.openPage(id))),
        ]}
      />
      <Menu
        name="Window"
        inFront={inFront}
        lines={[
          line('Minimise', () => workspace.minimise(item.key)),
          ...(small || look?.fixed ? [] : [line(maximised ? 'Restore' : 'Maximise', () => workspace.maximise(item.key, !maximised))]),
          ...(desktop ? [null, line('Show the desktop', desktop)] : []),
        ]}
      />
      <Menu name="Help" inFront={inFront} lines={[line('About Orbis', () => void workspace.navigate('/settings?tab=about'))]} />
    </>
  );
}

function Tool({ label, icon, press, worded }: { label: string; icon: ReactNode; press: (() => void) | undefined; worded?: boolean }) {
  return (
    <button
      type="button"
      part="toolbar.button"
      className="shell-control"
      aria-label={worded ? undefined : label}
      disabled={!press}
      onClick={() => press?.()}
    >
      <span part="toolbar.button.icon">{icon}</span>
      {worded ? <span part="toolbar.button.label">{label}</span> : null}
    </button>
  );
}

/** Turns window.html into the frame of every page window. */
export function createWindowFrame({
  nodes,
  asset,
  icons,
}: {
  nodes: readonly TemplateNode[];
  asset: TemplateHost['asset'];
  icons: Icons;
}): ComponentType<FrameProps> {
  const picture = createPictures(icons, asset);
  const named = usesPart(nodes, 'window.label');
  const asks = usesSlot(nodes, 'questions');
  const drawing = (name: string, Drawn: Drawing) => {
    const address = icons[name] && asset(icons[name].small);
    return address ? <img src={address} alt="" draggable={false} /> : <Drawn stroke={1.75} aria-hidden="true" />;
  };

  return function WindowFrame(props) {
    const { item, workspace, titleId, active, small, maximised, look, handle, body, question: asking } = props;
    const shows = (bar: WindowBar) => !look?.bars || look.bars.includes(bar);
    const page = useWindowPage(item);
    const { serverName } = useDesktopPreferences().preferences;
    const icon = item.category ? `${item.page}.${item.category}` : `page.${item.page}`;
    const scope = useThemeScope(nodes, { values: { 'window.title': item.title, 'window.icon': icon, 'window.address': page.address } });
    const format = useFormat();
    const { press, question } = useTemplateActions();
    const host: TemplateHost = {
      asset,
      picture,
      press,
      slot: ({ name }) => {
        if (name === 'questions') return <BodyPlace body={asking} />;
        if (name !== 'page') return null;
        return (
          <>
            {asks ? null : <BodyPlace body={asking} />}
            <BodyPlace body={body} />
          </>
        );
      },
      part: (node, children) => {
        const bar = { part: node.name, ...own(node.classes) };
        switch (node.name) {
          case 'window.title':
            return (
              <header
                {...bar}
                role="toolbar"
                aria-label={`${item.title} window controls`}
                className="page-window-grip"
                data-active={active}
                {...(small ? {} : handle)}
                onDoubleClick={({ target }) => {
                  if (!small && !look?.fixed && !(target as HTMLElement).closest('button')) workspace.maximise(item.key, !maximised);
                }}
              >
                {named ? null : <WindowName item={item} titleId={titleId} hidden />}
                {children}
              </header>
            );
          case 'window.label':
            return (
              <div {...bar} className="page-window-label">
                <WindowName item={item} titleId={titleId} />
              </div>
            );
          case 'window.controls':
            return (
              <div {...bar} className="page-window-controls">
                <WindowButtons {...props} />
              </div>
            );
          case 'window.menubar':
            return small || !shows('menubar') ? null : (
              <div {...bar}>
                <Menus {...props} page={page} />
              </div>
            );
          case 'window.toolbar':
            return shows('toolbar') ? (
              <div {...bar} role="toolbar" aria-label={`${item.title} tools`}>
                <Tool label="Back" worded icon={drawing('window.back', IconArrowLeft)} press={page.back} />
                <Tool label="Forward" icon={drawing('window.forward', IconArrowRight)} press={page.forward} />
                <span part="toolbar.separator" />
                <Tool label="Refresh" icon={<IconRefresh stroke={1.75} aria-hidden="true" />} press={page.refresh} />
              </div>
            ) : null;
          case 'window.address':
            return small || !shows('address') ? null : (
              <div {...bar}>
                <span part="window.address.icon" aria-hidden="true">
                  {picture(page.icon, '', [])}
                </span>
                <span part="window.address.label">{page.address}</span>
              </div>
            );
          case 'window.status':
            return small || !shows('status') ? null : (
              <div {...bar}>
                <span part="status.cell">{page.loading ? 'Loading' : item.unsaved ? 'Changes not saved' : 'Ready'}</span>
                <span part="status.cell">{serverName}</span>
              </div>
            );
          case 'button':
            return node.press && !press(node.press) ? null : undefined;
          default:
            return undefined;
        }
      },
    };
    return (
      <SmallPictures>
        <TemplateView nodes={resolveTemplate(nodes, scope, format)} host={host} />
        {question}
      </SmallPictures>
    );
  };
}
