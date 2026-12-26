import { createFormat, resolveTemplate } from '@runtipi/common/schemas/template-view';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { TemplateView, own, type TemplateHost } from '@/modules/widgets/template-view';
import { paletteNow, valueSheet } from '../loader/paint';
import type { SavedLook, SavedScreen } from '../loader/saved-look';
import { WakePart } from '../session/session-screen';
import { namesIn, themeTypes } from '../templates/template-names';
import { cleanFirstScreen } from './first-screen';

const asWritten = (path: string) => `orbis-asset:${path}`;

/** shutdown.html as it stands once Orbis sleeps. Null when the button is not in it, or when it shows a time that would be an old one. */
export function sleepMarkup(nodes: readonly TemplateNode[], server: string | undefined, waking: boolean) {
  const names = namesIn(nodes);
  if (names.has('clock.time') || names.has('clock.date')) return null;
  const values = {
    'server.name': server ?? 'Orbis',
    'user.name': '',
    'session.reason': 'suspend',
    'session.target': 'orbis',
    'session.step': waking ? 'Waking Orbis' : 'Orbis is suspended',
    'session.over': true,
    ...(waking && { 'session.waking': true }),
  };
  const host: TemplateHost = {
    asset: asWritten,
    press: () => undefined,
    picture: () => null,
    part: (node, children) =>
      node.name === 'power.wake' ? (
        <WakePart node={node} waking={waking}>
          {children}
        </WakePart>
      ) : undefined,
    scenes: (scenes) => {
      const scene = scenes.at(-1);
      return scene ? (
        <div className="session-scene" {...own(scene.classes)}>
          <TemplateView nodes={scene.children} host={host} />
        </div>
      ) : null;
    },
  };
  const holder = document.createElement('div');
  const root = createRoot(holder);
  flushSync(() =>
    root.render(
      <div part="shutdown" className="session-screen">
        <div className="session-screen-stage">
          <TemplateView nodes={resolveTemplate(nodes, { types: themeTypes, lists: {}, values }, createFormat({ hour12: false }))} host={host} />
        </div>
      </div>,
    ),
  );
  const markup = holder.cloneNode(true) as HTMLElement;
  root.unmount();
  cleanFirstScreen(markup, ['BUTTON']);
  return markup.querySelector('[part~="power.wake"]') ? markup.innerHTML : null;
}

export function makeSleepScreen(look: SavedLook): Omit<SavedScreen, 'v' | 'key'> {
  const root = document.documentElement;
  const { shutdown, tokens, glass, server } = look;
  const draw = (waking: boolean) => (shutdown && sleepMarkup(shutdown, server, waking)) ?? undefined;
  const values = valueSheet(tokens, asWritten);
  return {
    look,
    shade: root.dataset.desktopMode === 'light' ? 'light' : 'dark',
    ground: (!shutdown && getComputedStyle(root).getPropertyValue('--theme-background').trim()) || '#000',
    values,
    size: values.length + look.css.length,
    palette: paletteNow(root, glass, null),
    asleep: draw(false),
    waking: draw(true),
  };
}
