import { createFormat, resolveTemplate } from '@runtipi/common/schemas/template-view';
import type { Icon, Tokens } from '@runtipi/common/schemas/theme/manifest';
import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { TemplateView, own, type TemplateHost } from '@/modules/widgets/template-view';
import partsCss from '@/modules/widgets/template-view.css?inline';
import type { ColourMode } from '@/desktop/colour-mode';
import { valueSheet } from '../loader/paint';
import { asData } from '../loader/saved-look';
import { namesOf, usedCss } from '../loader/used-css';
import { coverPerson } from '../session/session-cover';
import { PlainScreen } from '../session/plain-screen';
import plainCss from '../session/plain-screen.css?inline';
import screenCss from '../session/session-screen.css?inline';
import { themeTypes } from '../templates/template-names';
import { cleanFirstScreen, firstScreenMark, firstScreenStep, type FirstScreen } from './first-screen';

export type FirstScreenSource = {
  mode: ColourMode | null;
  scheme: string | null;
  tokens: { light: Tokens; dark: Tokens };
  css: string;
  startup: readonly TemplateNode[] | null;
  question: readonly TemplateNode[] | null;
  icons: Record<string, Icon>;
  asset: (path: string) => string | undefined;
};

const usual = 'Loading your workspace';
const ownPictures = 'img[src^="data:,"]';
const stepMark = '\u2063step\u2063';

const dataOf = async (url: string) => asData(await (await fetch(url)).blob());

/** The page has no styles for the mark of Orbis yet, so it is a picture in the colours of now. */
function markOf(logo: Element, accent: string) {
  const mark = logo.cloneNode(true) as SVGElement;
  mark.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  mark.setAttribute('style', `--orbis-logo-colour:${accent};--orbis-logo-light:color-mix(in srgb,${accent} 28%,white)`);
  for (const name of ['class', 'part']) mark.removeAttribute(name);
  const image = document.createElement('img');
  image.setAttribute('part', logo.getAttribute('part') ?? '');
  image.className = 'first-screen-mark';
  image.alt = '';
  image.src = `data:image/svg+xml,${encodeURIComponent(mark.outerHTML)}`;
  return image;
}

const plain: readonly TemplateNode[] = [];
export function markupOf(nodes: readonly TemplateNode[] | null, afterRestart: boolean, accent = '#8cb9a7') {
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
            <PlainScreen cover={{ id: 0, look: undefined, played: false, template: 'startup', reason: 'logon', step: stepMark }} />
          )}
        </div>
      </div>,
    ),
  );
  const markup = holder.cloneNode(true) as HTMLElement;
  root.unmount();
  for (const logo of markup.querySelectorAll('svg[part]')) logo.replaceWith(markOf(logo, accent));
  cleanFirstScreen(markup);
  makePlace(markup, stepMark, '', usual);
  return markup;
}

function makePlace(markup: Node, mark: string, name: string, words = '') {
  const texts = document.createTreeWalker(markup, NodeFilter.SHOW_TEXT);
  const found: Text[] = [];
  while (texts.nextNode()) if (texts.currentNode.textContent?.includes(mark)) found.push(texts.currentNode as Text);
  for (const text of found) {
    const [before = '', after = ''] = text.data.split(mark);
    const place = document.createElement('span');
    place.setAttribute(firstScreenStep, name);
    place.textContent = words;
    text.replaceWith(before, place, after);
  }
}

const [titleMark, textMark] = ['\u2063title\u2063', '\u2063text\u2063'];
/** question.html with places for what Orbis has to say while the theme cannot be loaded. */
export function boxOf(nodes: readonly TemplateNode[], icons: Record<string, Icon>) {
  const values = { 'question.title': titleMark, 'question.text': textMark, 'question.sign': 'warning', 'question.icon': 'message.warning' };
  const host: TemplateHost = {
    asset: (path) => `data:,${path}`,
    press: () => undefined,
    picture: (name, alt, classes) => (icons[name] ? <img src={`data:,${icons[name].large}`} alt={alt} {...own(classes)} /> : null),
    slot: ({ name }) => (name === 'answers' ? <div className="theme-box-body" {...{ [firstScreenStep]: 'answers' }} /> : null),
  };
  const holder = document.createElement('div');
  const root = createRoot(holder);
  flushSync(() =>
    root.render(
      <TemplateView nodes={resolveTemplate(nodes, { types: themeTypes, lists: {}, values }, createFormat({ hour12: false }))} host={host} />,
    ),
  );
  const markup = holder.cloneNode(true) as HTMLElement;
  root.unmount();
  cleanFirstScreen(markup);
  makePlace(markup, titleMark, 'title');
  makePlace(markup, textMark, 'text');
  return markup;
}
const boxParts = ['question', 'question.title', 'question.text', 'question.actions', 'button', 'facts', 'facts.name', 'facts.value', 'code'];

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
  const { mode, scheme, tokens, startup, question, icons, asset } = source;
  const box = question && boxOf(question, icons);
  const [body, root] = [getComputedStyle(document.body), getComputedStyle(document.documentElement)];
  const first = markupOf(startup, false, root.getPropertyValue('--desktop-accent').trim() || undefined);
  const second = startup ? markupOf(startup, true) : first;
  const [parts, classes] = [
    new Set(['startup', 'startup.icon', 'startup.title', 'startup.text', 'progress', 'progress.bar', ...boxParts]),
    new Set<string>(),
  ];
  namesOf(startup ?? plain, parts, classes);
  namesOf(question ?? plain, parts, classes);
  const own = usedCss(source.css, parts, classes);
  const paths = new Set([...own.matchAll(/orbis-asset:(assets\/[\w./-]+)/g)].map(([, path]) => path ?? ''));
  for (const image of [
    ...first.querySelectorAll(ownPictures),
    ...second.querySelectorAll(ownPictures),
    ...(box?.querySelectorAll(ownPictures) ?? []),
  ])
    paths.add((image.getAttribute('src') ?? '').replace('data:,', ''));
  if (typeof tokens.light.font === 'string' && tokens.light.font.startsWith('assets/')) paths.add(tokens.light.font);
  const written = new Map<string, string>();
  await Promise.all(
    [...paths].map(async (path) => {
      const url = asset(path);
      if (url) written.set(path, await dataOf(url));
    }),
  );
  const data = (path: string) => written.get(path);
  const html = (markup: HTMLElement) => {
    for (const image of markup.querySelectorAll(ownPictures)) {
      const src = data((image.getAttribute('src') ?? '').replace('data:,', ''));
      if (src) image.setAttribute('src', src);
      else image.remove();
    }
    return markup.innerHTML;
  };
  const css = [
    valueSheet(tokens, data),
    own.replace(/orbis-asset:(assets\/[\w./-]+)/g, (_all, path: string) => data(path) ?? 'data:image/png,'),
  ].join('\n');
  const around = `${partsCss}\n${screenCss}\n${startup ? '' : `${plainCss}\n.first-screen-mark{inline-size:84px;block-size:84px}`}`;
  const all = `${css}\n${around}`;
  const values = [...new Set([...all.matchAll(/var\((--[\w-]+)/g)].map(([, name]) => name ?? ''))].flatMap((name) => {
    if (name.startsWith('--theme-') || own.includes(`${name}:`)) return [];
    const value = body.getPropertyValue(name).trim();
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
    ].join('\n'),
    html: firstHtml,
    ...(secondHtml !== firstHtml && { booting: secondHtml }),
    ...(box && { box: html(box) }),
  };
}
