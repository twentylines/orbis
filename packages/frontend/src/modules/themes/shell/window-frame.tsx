import { resolveTemplate } from '@runtipi/common/schemas/template-view';
import type { WindowBar } from '@runtipi/common/schemas/theme/registry';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { IconArrowLeft, IconArrowRight, IconRefresh, type Icon as Drawing } from '@tabler/icons-react';
import { useContext, useState, type ComponentType, type ReactNode } from 'react';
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
import { placeName, useWindowNames } from '../workspace/page-names';
import { pageDetails, pageIds } from '../workspace/page-registry';
import { stackId, type PageWindow, type PageWorkspace } from '../workspace/page-workspace';
import { BarPlace, BodyPlace, WindowButtons, WindowName, type FrameProps } from '../workspace/window-parts';
import { useWindowPlace, useWindowSteps } from '../workspace/window-steps';
import { AddressField, placeOf, useAddresses, type Typed } from './address-field';
import { drawBarPart, MenuRow } from './bar-parts';
import { createPictures, SmallPictures, type Icons } from './pictures';
import { usesPart, usesSlot } from './shell-parts';
import './shell.css';

/** Where the page of a window is, and what it is doing. */
function useWindowPage(item: PageWindow, workspace: PageWorkspace) {
  const { page, handle } = item;
  const { category, loading } = useWindowPlace(item);
  const steps = useWindowSteps(item, workspace);
  const names = useWindowNames();
  return {
    address: [placeName(names, page), ...(category ? [placeName(names, `${page}.${category.id}`, category.label)] : [])].join(' › '),
    icon: category ? `${page}.${category.id}` : `page.${page}`,
    loading,
    back: steps['go-back'],
    forward: steps['go-forward'],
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
  const names = useWindowNames();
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
          ...pageIds.filter(pageDetails).map((id) => line(placeName(names, id), () => workspace.openPage(id))),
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
  const writes = usesPart(nodes, 'window.address.field');
  const drawing = (name: string, Drawn: Drawing) => {
    const address = icons[name] && asset(icons[name].small);
    return address ? <img src={address} alt="" draggable={false} /> : <Drawn stroke={1.75} aria-hidden="true" />;
  };

  return function WindowFrame(props) {
    const { item, workspace, titleId, active, small, maximised, look, handle, body, question: asking, bars } = props;
    const shows = (bar: WindowBar) => !bars.brought.includes(bar) && (!look?.bars || look.bars.includes(bar));
    const page = useWindowPage(item, workspace);
    const { serverName } = useDesktopPreferences().preferences;
    const icon = props.icon ?? (item.category ? `${item.page}.${item.category}` : `page.${item.page}`);
    const scope = useThemeScope(nodes, { values: { 'window.title': item.title, 'window.icon': icon, 'window.address': page.address } });
    const format = useFormat();
    const { press, able, ticked, question } = useTemplateActions();
    const [typed, type] = useState<Typed>(null);
    const addresses = useAddresses(writes && active);
    const goTo = (target: { path: string } | { app: string }) =>
      'app' in target ? press({ action: 'open-app', target: target.app })?.() : void workspace.navigate(target.path);
    const wanted = placeOf(addresses, typed);
    const go = wanted
      ? () => {
          type(null);
          goTo(wanted);
        }
      : undefined;
    const standardTools = (
      <>
        <Tool label="Back" worded icon={drawing('window.back', IconArrowLeft)} press={page.back} />
        <Tool label="Forward" icon={drawing('window.forward', IconArrowRight)} press={page.forward} />
        <span part="toolbar.separator" />
        <Tool label="Refresh" icon={drawing('window.refresh', IconRefresh)} press={page.refresh} />
      </>
    );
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
            return (
              <>
                <BarPlace bar="menubar" bars={bars} />
                {small || !shows('menubar') ? null : (
                  <div {...bar}>{node.children.length ? <MenuRow>{children}</MenuRow> : <Menus {...props} page={page} />}</div>
                )}
              </>
            );
          case 'window.toolbar':
            return (
              <>
                <BarPlace bar="toolbar" bars={bars} />
                {shows('toolbar') ? (
                  <div {...bar} role="toolbar" aria-label={`${item.title} tools`}>
                    {node.children.length ? children : standardTools}
                  </div>
                ) : null}
              </>
            );
          case 'menubar.item':
          case 'toolbar.button':
            return drawBarPart(
              node,
              host,
              ({ press: action }) => {
                if (!action) return null;
                const run = action.action === 'go' ? go : press(action);
                return run ? { run, ticked: ticked(action) } : action.action === 'go' || able(action.action) ? { grey: true } : null;
              },
              () => topWindow() === stackId(item.key),
            );
          case 'window.address':
            return small || !shows('address') ? null : (
              <div {...bar}>
                <span part="window.address.icon" aria-hidden="true">
                  {picture(page.icon, '', [])}
                </span>
                {writes ? children : <span part="window.address.label">{page.address}</span>}
              </div>
            );
          case 'window.address.field':
            return (
              <AddressField shown={page.address} typed={typed} type={type} rows={addresses} go={goTo} picture={picture} classes={node.classes} />
            );
          case 'window.status':
            return (
              <>
                <BarPlace bar="status" bars={bars} />
                {small || !shows('status') ? null : (
                  <div {...bar}>
                    {children}
                    <span part="status.cell">{page.loading ? 'Loading' : item.unsaved ? 'Changes not saved' : 'Ready'}</span>
                    <span part="status.cell">{serverName}</span>
                  </div>
                )}
              </>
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
