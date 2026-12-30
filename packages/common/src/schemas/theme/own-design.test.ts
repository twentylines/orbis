import { describe, expect, it } from 'bun:test';
import { resolveTemplate } from '../template-view.js';
import { checkFolder } from './check.js';
import { checkCss } from './css.js';
import { checkSvg } from './svg.js';

const drawing = (inside: string, more = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"${more}>${inside}</svg>`;
const problems = (source: string, options = {}) => checkCss(source, options).messages.map(({ message }) => message);
const folder = (files: Record<string, string>) =>
  checkFolder(
    new Map(
      Object.entries({ 'theme.json': '{ "api": 1, "id": "own", "name": "Own", "version": "1.0.0" }', ...files }).map(([path, text]) => [
        path,
        new TextEncoder().encode(text),
      ]),
    ),
  );

describe('a drawing written by hand', () => {
  it.each([
    drawing('<path d="M0 0L10 10" stroke="#fff"/>'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<!-- hills -->\n${drawing('<g><circle r="2"/></g>', ' width="100"')}\n`,
    drawing('<defs><linearGradient id="a"><stop offset="0" stop-color="red"/></linearGradient></defs><rect fill="url(#a)" width="9" height="9"/>'),
    drawing('<defs><circle id="star" r="1"/></defs><use href="#star" x="3"/><text x="1" y="2">A &amp; B</text>'),
    drawing('<style>.a { fill: url(#b); opacity: .5 }</style><path class="a" d="M0 0"/>'),
  ])('is fine: %s', (source) => expect(checkSvg(source)).toBeNull());

  it.each([
    drawing('<script>alert(1)</script>'),
    drawing('<ScRiPt>alert(1)</ScRiPt>'),
    drawing('<foreignObject><p>x</p></foreignObject>'),
    drawing('<image href="https://example.com/a.png"/>'),
    drawing('<a href="https://example.com"><path d="M0 0"/></a>'),
    drawing('<use href="https://example.com/a.svg#b"/>'),
    drawing('<use xlink:href="data:image/svg+xml,a"/>'),
    drawing('<path d="M0 0" onclick="alert(1)"/>'),
    drawing('<path d="M0 0" ONLOAD = "alert(1)"/>'),
    drawing('<rect fill="url(https://example.com/a)"/>'),
    drawing('<rect fill="url( \'//example.com/a\')"/>'),
    drawing('<rect style="fill:u\\72l(//example.com)"/>'),
    drawing('<rect style="fill:&#117;rl(//example.com)"/>'),
    drawing('<style>@import "//example.com/a.css";</style>'),
    drawing('<style>a{background:u\\rl(//example.com)}</style>'),
    drawing('<style>a{x:&#64;import}</style>'),
    drawing('<style><![CDATA[@import "//example.com"]]></style>'),
    drawing('<animate attributeName="x" to="5" repeatCount="indefinite"/>'),
    drawing('<set attributeName="href" to="javascript:alert(1)"/>'),
    drawing('<text>&evil;</text>'),
    `<!DOCTYPE svg [<!ENTITY evil "x">]>${drawing('')}`,
    `<?xml-stylesheet href="//example.com/a.css"?>${drawing('')}`,
    drawing('', ' xmlns:x="http://www.w3.org/1999/xhtml"'),
    `<svg xmlns="http://www.w3.org/1999/xhtml" viewBox="0 0 1 1"/>`,
    '<svg viewBox="0 0 1 1"/>',
    drawing('<g>'),
    drawing('</g>'),
    `${drawing('')}<p>x</p>`,
    `${drawing('')}${drawing('')}`,
    '<html></html>',
    'words',
    '',
  ])('is refused: %s', (source) => expect(checkSvg(source)).not.toBeNull());

  it('stands in templates, in css and as a wallpaper', () => {
    const { ok, messages, assets } = folder({
      'theme.json': '{ "api": 1, "id": "own", "name": "Own", "version": "1.0.0", "wallpaper": "assets/sky.svg" }',
      'theme.css': '[part="card"] { background: url("assets/card.svg") }',
      'templates/topbar.html': '<img src="assets/mark.svg" alt=""><slot name="tray"/>',
      ...Object.fromEntries(['sky', 'card', 'mark'].map((name) => [`assets/${name}.svg`, drawing('')])),
    });
    expect(messages).toEqual([]);
    expect(ok).toBe(true);
    expect(assets).toHaveLength(3);
  });
});

describe('css for a design of its own', () => {
  it('gives anything on the screen another look on each page', () => {
    const { css, messages } = checkCss(':root[page="apps"] [part="taskbar"] { color: red } :root[page="settings.security"][dark] { --wash: blue }', {
      id: 'own',
    });
    expect(messages).toEqual([]);
    expect(css).toContain('[data-page~="apps"] [part~="taskbar"]{color:red}');
    expect(css).toContain(':root[data-desktop-mode="dark"][data-page~="settings.security"]{--t-own-wash:blue}');
    expect(problems('[part="page"][page="app"] { color: red }')).toEqual([]);
    expect(problems(':root[page="aps"] [part="taskbar"] { color: red }')).toEqual(['There is no page called "aps".']);
  });

  it('lets a calm movement go on, and stops it for whoever wants less', () => {
    const turning = '@keyframes orbit { to { rotate: 360deg } } [part="card"] { animation: orbit 40s linear infinite }';
    const { css, messages } = checkCss(turning, { id: 'own' });
    expect(messages).toEqual([]);
    expect(css).toContain(':is(:root:is([data-orbis-motion="reduced"],[data-orbis-effects="low"]),#orbis#orbis) [part~="card"]{animation:none}');
    expect(css).toContain('prefers-reduced-motion');
    expect(problems(turning.replace('40s', '2s'))).toEqual(['This animation never stops and is quick.']);
    expect(problems(turning.replace('rotate: 360deg', 'letter-spacing: 1em'))).toHaveLength(1);
  });

  it('places only the bars freely, and ties movements to scrolling', () => {
    expect(problems('[part="topbar"], [part="taskbar"] { position: fixed; inset: 0 auto 0 0 }')).toEqual([]);
    expect(problems('[part="topbar"], [part="card"] { position: fixed }')).toHaveLength(1);
    expect(problems('[part="card"] { animation-timeline: view(block); animation-range: entry }')).toEqual([]);
  });
});

describe('bars of their own', () => {
  it('replace one bar and leave the rest of Orbis', () => {
    const { ok, messages } = folder({
      'theme.json': '{ "api": 1, "id": "own", "name": "Own", "version": "1.0.0", "presentation": { "base": "orbis" } }',
      'theme.css': '.load { width: calc(var(--value) * 1%) }',
      'templates/topbar.html':
        '<img src="{page.icon}" alt=""><h2>{page.title}</h2><div class="load" value="{cpu.percent}"></div><slot name="search"/><slot name="tray"/><slot name="dots"/>',
      'templates/dock.html':
        '<repeat items="pages"><part name="button" action="open-page">{title}</part></repeat><part name="button" kind="primary" action="search">Find</part>',
    });
    expect(messages).toEqual([]);
    expect(ok).toBe(true);
  });

  it('need a way to the pages', () => {
    expect(folder({ 'templates/dock.html': '<p>{server.name}</p>' }).messages).toMatchObject([
      { level: 'error', message: 'This menu has no way to open the pages of Orbis.' },
    ]);
    expect(folder({ 'templates/topbar.html': '<p>{page.title}</p>' }).messages).toMatchObject([
      { level: 'warning', message: 'This bar does not show what Orbis is doing.' },
    ]);
  });

  it('gives an element of its own a live reading', () => {
    const { templates, messages } = folder({ 'templates/topbar.html': '<div value="{memory.percent}">x</div><slot name="tray"/>' });
    expect(messages).toEqual([]);
    const format = String;
    const draw = (percent?: number) =>
      resolveTemplate(templates.topbar ?? [], { values: percent === undefined ? {} : { 'memory.percent': percent }, lists: {} }, format)[0];
    expect(draw(140)).toMatchObject({ tag: 'div', percent: 100 });
    expect(draw()).toMatchObject({ percent: null });
    expect(folder({ 'templates/topbar.html': '<div value="{server.name}">x</div><slot name="tray"/>' }).messages).toMatchObject([
      { message: 'value is a percentage here.' },
    ]);
  });
});
