import { resolveTemplate, type ViewAction } from '@runtipi/common/schemas/template-view';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { useMemo, useState, type ComponentType } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useLocation } from 'react-router';
import { AskBar } from '@/desktop/ask-bar';
import { ClockDots } from '@/desktop/bar-clock';
import { useTemplateActions, type ShellActions } from '@/modules/widgets/template-actions';
import { own, TemplateView, type TemplateHost } from '@/modules/widgets/template-view';
import { useLook } from '../active-look';
import { useFormat } from '../templates/page-arrangement';
import { useThemeScope } from '../templates/theme-scope';
import { isOpenPage, pageNames } from '../workspace/current-page';
import { placeName } from '../workspace/page-names';
import { ClockButton } from './clock-calendar';
import { createPictures, type Icons } from './pictures';
import { EndSession } from './power-question';
import { usesAction, usesPart, usesSlot } from './shell-parts';
import { TrayControls } from './tray-controls';
import './theme-bar.css';

export type ThemeBarProps = {
  ending: boolean;
  logOut: () => void;
  /** It shows what Orbis is doing, the minimised apps or the way out, because nothing else on the screen does. */
  duties: { apps: boolean; leave: boolean };
};
type Place = 'topbar' | 'dock';
/** What stands in it decides what the other bar has to show. */
export type ThemeBar = { View: ComponentType<ThemeBarProps>; has: { tray: boolean; leave: boolean; search: boolean } };

/** One bar of a theme beside the pages of Orbis: topbar.html above them or dock.html below. */
export function createThemeBar(
  place: Place,
  nodes: readonly TemplateNode[],
  { asset, icons, failed }: { asset: TemplateHost['asset']; icons: Icons; failed: (error: unknown) => void },
): ThemeBar {
  const picture = createPictures(icons, asset);
  const has = { tray: usesSlot(nodes, 'tray'), leave: usesAction(nodes, 'log-out', 'power'), search: usesSlot(nodes, 'search') };
  const hasClock = usesPart(nodes, 'tray.clock');

  function Bar({ ending, logOut, duties }: ThemeBarProps) {
    const location = useLocation();
    const look = useLook();
    const [asked, ask] = useState(false);
    const [page = 'home'] = pageNames(location);
    const names = look?.theme?.windows;
    const scope = useThemeScope(nodes, {
      values: { 'page.title': page === 'app' ? 'Application' : placeName(names, page), 'page.icon': `page.${page === 'app' ? 'apps' : page}` },
    });
    const format = useFormat();
    const shell = useMemo<ShellActions>(() => ({ 'log-out': logOut, power: () => ask(true) }), [logOut]);
    const { press, question } = useTemplateActions(shell);
    const host: TemplateHost = {
      asset,
      picture,
      press,
      current: ({ action, target }: ViewAction) => action === 'open-page' && isOpenPage(location, target),
      slot: ({ name }) => {
        if (name === 'search') return <AskBar />;
        if (name === 'dots') return <ClockDots />;
        if (name === 'tray') return <TrayControls icons={icons} asset={asset} listed={!duties.apps} logOut={duties.leave ? logOut : undefined} />;
        return null;
      },
      part: (node, children) => (node.name === 'tray.clock' && hasClock ? <ClockButton {...own(node.classes)}>{children}</ClockButton> : undefined),
    };
    const view = <TemplateView nodes={resolveTemplate(nodes, scope, format)} host={host} />;
    const bar = { className: 'theme-bar', 'data-theme-bar': place, inert: ending };
    return (
      <>
        <div className="theme-bar-place" data-place={place}>
          {place === 'topbar' ? (
            <header part="topbar" {...bar}>
              {view}
            </header>
          ) : (
            <nav part="taskbar" aria-label="Main navigation" {...bar}>
              {view}
            </nav>
          )}
        </div>
        {asked ? <EndSession Box={look?.theme?.power} close={() => ask(false)} logOut={logOut} /> : null}
        {question}
      </>
    );
  }
  const View = (props: ThemeBarProps) => (
    <ErrorBoundary fallback={null} onError={failed}>
      <Bar {...props} />
    </ErrorBoundary>
  );
  return { View, has };
}
