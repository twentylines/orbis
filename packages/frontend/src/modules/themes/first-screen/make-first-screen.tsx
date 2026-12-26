import { createFormat, resolveTemplate } from '@runtipi/common/schemas/template-view';
import type { Tokens } from '@runtipi/common/schemas/theme/manifest';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { TemplateView, own, type TemplateHost } from '@/modules/widgets/template-view';
import partsCss from '@/modules/widgets/template-view.css?inline';
import type { ColourMode } from '@/desktop/colour-mode';
import { valueSheet } from '../loader/paint';
import { namesOf, usedCss } from '../loader/used-css';
import { coverPerson } from '../session/session-cover';
import screenCss from '../session/session-screen.css?inline';
import { themeTypes } from '../templates/template-names';
import { cleanFirstScreen, firstScreenMark, firstScreenStep, type FirstScreen } from './first-screen';

export type FirstScreenSource = {
  mode: ColourMode | null;
  scheme: string | null;
  tokens: { light: Tokens; dark: Tokens };
  css: string;
  startup: readonly TemplateNode[] | null;
  asset: (path: string) => string | undefined;
  /** Undefined is the picture of the account, null the plain colour. */
  wallpaper: string | null | undefined;
};

const usual = 'Loading your workspace';
const stepMark = '\u2063step\u2063';

async function asData(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
const dataOf = async (url: string) => asData(await (await fetch(url)).blob());

/** Small enough to be there at once, and large enough to be recognised. */
async function smallPicture(url: string) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const scale = Math.min(1, 1280 / image.naturalWidth);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(image.naturalWidth * scale);
  canvas.height = Math.round(image.naturalHeight * scale);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser cannot draw pictures.');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.7);
}

const plain: readonly TemplateNode[] = [];
export function markupOf(nodes: readonly TemplateNode[] | null, afterRestart: boolean) {
  const values = {
    'server.name': coverPerson().server ?? 'Orbis',
    'user.name': '',
    'session.reason': 'logon',
    'session.step': stepMark,
    ...(afterRestart && { 'session.after-restart': true }),
  };
  const host: TemplateHost = {
    asset: (path) => `data:,${path}`,
    press: () => undefined,
    picture: () => null,
    scenes: ([scene]) =>
      scene ? (
        <div className="session-scene" {...own(scene.classes)}>
          <TemplateView nodes={scene.children} host={host} />
        </div>
      ) : null,
  };
  const holder = document.createElement('div');
  const root = createRoot(holder);
  flushSync(() =>
    root.render(
      <div part="startup" className="session-screen">
        <div className="session-screen-stage">
          {nodes ? (
            <TemplateView nodes={resolveTemplate(nodes, { types: themeTypes, lists: {}, values }, createFormat({ hour12: false }))} host={host} />
          ) : (
            <div className="first-screen-plain">
              <img part="startup.icon" src="data:,mark" alt="" draggable={false} />
              <h1 part="startup.title">{stepMark}</h1>
              <div part="progress" className="template-progress" aria-busy="true">
                <span part="progress.bar" />
              </div>
            </div>
          )}
        </div>
      </div>,
    ),
  );
  const markup = holder.cloneNode(true) as HTMLElement;
  root.unmount();
  cleanFirstScreen(markup);
  const texts = document.createTreeWalker(markup, NodeFilter.SHOW_TEXT);
  const steps: Text[] = [];
  while (texts.nextNode()) if (texts.currentNode.textContent?.includes(stepMark)) steps.push(texts.currentNode as Text);
  for (const text of steps) {
    const [before = '', after = ''] = text.data.split(stepMark);
    const step = document.createElement('span');
    step.setAttribute(firstScreenStep, '');
    step.textContent = usual;
    text.replaceWith(before, step, after);
  }
  return markup;
}

const plainCss = `
.first-screen-plain{min-block-size:100%;display:grid;place-content:center;justify-items:center;gap:20px;padding:24px;box-sizing:border-box;text-align:center}
.first-screen-plain>img{inline-size:72px;block-size:72px}
.first-screen-plain>h1{margin:0;font-size:1.25rem;font-weight:600}
.first-screen-plain>.template-progress{inline-size:min(220px,60vw)}
`;
const inherited = [
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'line-height',
  'letter-spacing',
  'color',
  '-webkit-font-smoothing',
] as const;

/** Draws the start screen of a theme once out of sight and writes down everything it needs. */
export async function makeFirstScreen(key: string, source: FirstScreenSource): Promise<FirstScreen> {
  const { mode, scheme, tokens, startup, asset, wallpaper } = source;
  const first = markupOf(startup, false);
  const second = startup ? markupOf(startup, true) : first;
  const [parts, classes] = [new Set(['startup', 'startup.icon', 'startup.title', 'progress', 'progress.bar']), new Set<string>()];
  namesOf(startup ?? plain, parts, classes);
  const own = usedCss(source.css, parts, classes);
  const paths = new Set([...own.matchAll(/orbis-asset:(assets\/[\w./-]+)/g)].map(([, path]) => path ?? ''));
  for (const image of [...first.querySelectorAll('img'), ...second.querySelectorAll('img')])
    paths.add((image.getAttribute('src') ?? '').replace('data:,', ''));
  if (typeof tokens.light.font === 'string' && tokens.light.font.startsWith('assets/')) paths.add(tokens.light.font);
  const written = new Map<string, string>();
  await Promise.all(
    [...paths].map(async (path) => {
      const url = path === 'mark' ? '/icons/orbis.svg' : asset(path);
      if (url) written.set(path, await dataOf(url));
    }),
  );
  const data = (path: string) => written.get(path);
  const html = (markup: HTMLElement) => {
    for (const image of markup.querySelectorAll('img')) {
      const src = data((image.getAttribute('src') ?? '').replace('data:,', ''));
      if (src) image.setAttribute('src', src);
      else image.remove();
    }
    return markup.innerHTML;
  };
  const [body, root] = [getComputedStyle(document.body), getComputedStyle(document.documentElement)];
  const picture = !startup && wallpaper ? await smallPicture(wallpaper).catch(() => null) : null;
  const css = [
    valueSheet(tokens, data),
    own.replace(/orbis-asset:(assets\/[\w./-]+)/g, (_all, path: string) => data(path) ?? 'data:image/png,'),
  ].join('\n');
  const around = `${partsCss}\n${screenCss}\n${startup ? '' : plainCss}`;
  const all = `${css}\n${around}`;
  const values = [...new Set([...all.matchAll(/var\((--[\w-]+)/g)].map(([, name]) => name ?? ''))].flatMap((name) => {
    if (name.startsWith('--theme-') || own.includes(`${name}:`)) return [];
    const value = (root.getPropertyValue(name) || body.getPropertyValue(name)).trim();
    return value && !/url\(/i.test(value) ? [`${name}:${value}`] : [];
  });
  const ground = root.getPropertyValue('--theme-background').trim() || root.getPropertyValue('--desktop-wallpaper-base').trim() || '#05080e';
  const mine = `[${firstScreenMark}]`;
  const [firstHtml, secondHtml] = [html(first), html(second)];
  return {
    v: 1,
    key,
    mode,
    scheme,
    ground,
    css: [
      `${mine}{position:fixed;inset:0;z-index:2147483647;overflow:hidden;background:${ground};${[...values, ...inherited.map((name) => `${name}:${body.getPropertyValue(name)}`)].join(';')}}`,
      `html:has(>${mine}){background:${ground}}`,
      around,
      css,
      picture ? `${mine}>.session-screen{background:${ground} url("${picture}") center/cover}` : '',
    ].join('\n'),
    html: firstHtml,
    ...(secondHtml !== firstHtml && { booting: secondHtml }),
  };
}
