import { describe, expect, it } from 'bun:test';
import { checkCss } from './css.js';
import { checkFolder } from './check.js';
import { checkManifest } from './manifest.js';
import { referenceText } from './reference.js';
import { actions, currentName, data, lists, modules, partInfo, parts, sounds, tokens } from './registry.js';
import { checkTemplate } from './template.js';
import { compareVersions, parseVersion } from './version.js';
import { widgetExamples } from './widget-examples';

const css = (source: string, options = {}) => checkCss(source, options);
const problems = (source: string, options = {}) => css(source, options).messages.map(({ line, message }) => `${line} ${message}`);
const bytes = (text: string) => new TextEncoder().encode(text);
const png = (width = 4, height = 4) => {
  const file = new Uint8Array(33);
  file.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(file.buffer).setUint32(16, width);
  new DataView(file.buffer).setUint32(20, height);
  return file;
};
const folder = (files: Record<string, string | Uint8Array>) =>
  checkFolder(new Map(Object.entries(files).map(([path, value]) => [path, typeof value === 'string' ? bytes(value) : value])));
const progressWindow = `<img src="{task.icon}" alt=""><p>{task.step}</p><part name="progress" value="{task.percent}"/><p>{task.text}</p>
  <if data="task.busy"><part name="button" action="cancel-task">Cancel</part></if>
  <if data="task.busy" not><if data="task.openable"><part name="button" action="open-app">Open</part></if>
  <if data="task.state" is="failed"><part name="button" action="task-details">Details</part></if>
  <part name="button" action="close-window">Close</part></if>`;
const minimal = JSON.stringify({ api: 1, id: 'plain', name: 'Plain', version: '1.0.0' });

describe('theme css', () => {
  it('accepts every public part with its states and writes the attribute Orbis uses', () => {
    for (const name of Object.keys(parts)) {
      const info = partInfo(name);
      for (const state of ['', ...(info?.states ?? [])]) {
        const { messages, css } = checkCss(`[part="${name}"]${state && `[${state}]`} { color: red }`);
        expect(messages, `${name} ${state}`).toEqual([]);
        expect(css).toContain(info?.selectors?.[0] ?? `[part~="${name}"]`);
      }
    }
  });

  it('writes a rule for each browser where they name a piece differently', () => {
    const { messages, css } = checkCss('[part="slider"]:hover [part="slider.thumb"], [part="slider.track"] { background: red }');
    expect(messages).toEqual([]);
    expect(css.split('\n')).toEqual([
      expect.stringMatching(/\[part~="slider"\]:hover::-webkit-slider-thumb,.*\[part~="slider"\]::-webkit-slider-runnable-track\{/),
      expect.stringMatching(/\[part~="slider"\]:hover::-moz-range-thumb,.*\[part~="slider"\]::-moz-range-track\{/),
    ]);
  });

  it('keeps ordinary styling working', () => {
    const { messages, css } = checkCss(`
      :root[dark] { --glow: #123 }
      [part="dialog"] [part="button"][primary]:not([disabled]):hover, [part="button"]:first-child { background: linear-gradient(var(--accent), var(--glow)) }
      [part="page"][page="settings"] [part="card"]::before { content: "» "; }
      @media (max-width: 700px) { [part="window"] { border-radius: 0 } }
      @keyframes rise { from { transform: translateY(8px); opacity: 0 } }
      [part="window"] { animation: rise .2s ease-out }
      [part="wallpaper"] { background: url(assets/hills.jpg) center / cover }`);
    expect(messages).toEqual([]);
    expect(css).toContain(':root[data-desktop-mode="dark"]{--t-glow:#123}');
    expect(css).toContain('var(--theme-accent)');
    expect(css).toContain('[data-page="settings"]');
    expect(css).toContain('animation:t-rise .2s ease-out');
    expect(css).toMatch(/prefers-reduced-motion:reduce\)\{[^}]*\[part~="window"\]\{animation:none;transition:none\}/);
    expect(css).toContain('url("orbis-asset:assets/hills.jpg")');
  });

  it.each([
    ['[part="window"] { background: url(https://example.com/a.png) }', 'A theme cannot load anything from outside its folder.'],
    ['[part="window"] { background: url("//example.com/a.png") }', 'A theme cannot load anything from outside its folder.'],
    ['[part="window"] { background: url(assets/../../secret.png) }', '"assets/../../secret.png" is not a file in assets.'],
    ['[part="window"] { background: \\75rl(https://example.com) }', 'A backslash is only allowed inside quotes.'],
    ['[part="window"] { background: image-set("https://example.com/a.png" 1x) }', 'image-set() is not allowed.'],
    ['@import "https://example.com/a.css";', '@import is not allowed.'],
    ['[part="window"] { position: fixed }', 'position: fixed could cover the way back to the default look.'],
    ['[part="window"] { position: var(--p) }', '"position" needs a plain value.'],
    ['[part="window"] { z-index: 2147483647 }', 'Orbis keeps the order of windows and messages.'],
    ['[part="button"] { display: none }', '"button" cannot be hidden, because people need it.'],
    ['[part="login.form"] { opacity: 0 }', '"login.form" cannot be hidden, because people need it.'],
    ['[part="window"] { animation: spin 1s infinite }', 'This animation never stops and is quick.'],
    [
      '@keyframes a { to { clip-path: inset(0) } } [part="window"] { animation: a 5s infinite }',
      '"a" never stops and changes more than position, size and opacity.',
    ],
    ['[part="power.wake"] { animation: spin 1s infinite }', 'This light breathes too quickly.'],
    ['[part="window"] { animation: spin 5s 100 }', 'This animation runs longer than 10 seconds.'],
    ['[part="window"] { animation: spin calc(1s * 9999) }', 'The length of an animation has to be a plain number.'],
    ['[part="window"] { animation-duration: 4s }', '"animation-duration" is not allowed.'],
    ['@keyframes a { to { left: 9px } }', '"left" cannot be animated.'],
    ['[part="window"] { backdrop-filter: blur(900px) }', 'A blur of 900px is too slow for many devices.'],
    ['[part="window"] { color: red !important }', '!important is not needed.'],
    ['[part="field"]::before { content: attr(value) }', 'attr() is not allowed.'],
    ['* { color: red }', '* would reach pieces of Orbis that have no public name.'],
    ['.btn { color: red }', 'No template in this folder uses class="btn".'],
    ['#orbis-escape { color: red }', '"#orbis-escape" is not allowed in a selector.'],
    ['[data-secret="1"] { color: red }', '[data-secret] needs a part.'],
    ['[part="window"][minimised] { color: red }', '"window" has no state called "minimised".'],
    ['[part="windw"] { color: red }', 'There is no part called "windw".'],
    ['[part="window"] { color: red', 'This rule is never closed.'],
    [':root { color: red }', ':root only holds own variables, not "color".'],
    ['[part="window"] { &:hover { color: red } }', 'Rules inside rules are not supported.'],
    [
      '@media (prefers-color-scheme: dark) { [part="window"] { color: red } }',
      'The colours follow the choice made in Orbis, not the one of the device.',
    ],
  ])('explains %s', (source, message) => {
    const { messages } = css(source);
    expect(messages[0]).toMatchObject({ level: 'error', file: 'theme.css', line: 1, message });
    expect(messages[0]?.fix).toBeTruthy();
  });

  it('cannot be left through a string, a comment or a closing tag', () => {
    const { css } = checkCss('[part="card"]::before { content: "</style><script>alert(1)</script>\\"}" } /* } [part="window"] { color: red } */');
    expect(css).not.toContain('</style');
    expect(css).not.toContain('color:red');
    expect(css.match(/[{}]/g)).toHaveLength(3);
  });

  it('drops only the broken rule', () => {
    const { css, messages } = checkCss('[part="nothing"] { color: red }\n[part="card"] { colour: var(--x; }\n[part="card"] { color: blue }');
    expect(messages.map(({ line }) => line)).toEqual([1, 2]);
    expect(css).toContain('{color:blue}');
  });

  it('keeps a widget inside itself', () => {
    const { css } = checkCss(':root[dark] { --a: #000 } [part="card"], .line { color: red }', { scope: '[data-widget="load"]', classes: ['line'] });
    for (const selector of css.split('\n').flatMap((rule) => rule.slice(0, rule.indexOf('{')).split(/,(?=:is\(:root)/)))
      expect(selector).toContain('[data-widget="load"]');
  });

  it('gives shared names to one folder only', () => {
    const source = `@font-face { font-family: "Retro UI"; src: url(assets/a.woff2) format( "woff2" ); font-weight: 400 }
      @keyframes fade { to { opacity: 0 } }
      [part="card"] { animation: fade 1s; --size: 2px; width: var(--size); font-family: Retro UI, sans-serif }`;
    const [one, two] = ['one', 'two'].map((id) => checkCss(source, { id }));
    expect(one?.messages).toEqual([]);
    expect(one?.css).toContain('@keyframes t-one-fade');
    expect(one?.css).toContain('animation:t-one-fade 1s');
    expect(one?.css).toContain('font-family:"t-one-retro ui";src:url("orbis-asset:assets/a.woff2");font-weight:400');
    expect(one?.css).toContain('font-family:"t-one-retro ui",sans-serif');
    expect(one?.css).toContain('var(--t-one-size)');
    expect(two?.css).not.toContain('t-one');
  });

  it('refuses a folder with an error behind many warnings', () => {
    const extra = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`unknown${index}`, 1]));
    const { messages } = checkManifest(JSON.stringify({ ...JSON.parse(minimal), ...extra, tokens: { accent: 'nothing' } }), 'theme');
    expect(messages.at(-1)).toMatchObject({ level: 'error', message: '"accent" is not a colour.' });
  });

  it('refuses huge files without reading them', () => {
    expect(problems('a'.repeat(300_000))).toEqual(['1 The file is larger than 256 KB.']);
  });
});

describe('templates', () => {
  const shell = `<div class="screen">
  <slot name="windows"/>
  <part name="taskbar">
    <part name="taskbar.start">Start</part>
    <repeat items="windows"><part name="taskbar.task"><img src="{icon}" alt=""> {title}</part></repeat>
    <part name="tray"><part name="tray.clock"/></part>
  </part>
</div>`;

  it('reads a shell into plain data', () => {
    const { messages, nodes, classes } = checkTemplate(shell, 'shell');
    expect(messages).toEqual([]);
    expect(classes).toEqual(['screen']);
    expect(nodes[0]).toMatchObject({
      type: 'element',
      children: [
        { type: 'slot', name: 'windows' },
        {
          type: 'part',
          children: [
            { type: 'part', name: 'taskbar.start', children: [{ type: 'text', text: ['Start'] }] },
            { type: 'repeat', items: 'windows' },
            {},
          ],
        },
      ],
    });
  });

  it.each([
    ['<script>alert(1)</script>', '<script> is not allowed.'],
    ['<div onclick="alert(1)">x</div>', '<div> has no attribute "onclick".'],
    ['<div style="position:fixed">x</div>', '<div> has no attribute "style".'],
    ['<img src="https://example.com/x.png" alt="">', 'A picture cannot be loaded from outside the folder.'],
    ['<img src="javascript:alert(1)" alt="">', 'A picture cannot be loaded from outside the folder.'],
    ['<part name="login.form"/>', '"login.form" is drawn by Orbis and cannot be placed.'],
    ['<part name="button" action="delete-everything">x</part>', '"delete-everything" is not known here.'],
    ['<part name="button" action="open-page" target="setings">x</part>', 'There is no page called "setings".'],
    ['<part name="button" action="stop-app" target="../x">x</part>', '"../x" is not the id of an app.'],
    ['<module name="settings.security"/>', '"settings.security" belongs to the page "settings".'],
    ['<p>{user.password}</p>', 'There is no value called "user.password" here.'],
    ['<p>{title}</p>', 'There is no value called "title" here.'],
    ['<p>open', '<p> is never closed.'],
    ['<p>x</div></p>', '</div> closes nothing.'],
    ['<repeat items="apps"><repeat items="apps">{title}</repeat></repeat>', 'A list cannot stand inside another list.'],
    ['<part name="button" action="search"><part name="button" action="search">x</part></part>', 'A button cannot stand inside another button.'],
    ['<part name="progress" value="{server.name}"/>', '{server.name} is not a percentage.'],
    [`${'<div>'.repeat(40)}`, 'Elements are nested more than 16 deep.'],
    ['<p>x</p>'.repeat(700), 'There are more than 600 elements.'],
  ])('explains %s', (source, message) => {
    const { messages } = checkTemplate(source, 'page.home');
    expect(messages.map((entry) => entry.message)).toContain(message);
    expect(messages.every(({ fix, line }) => fix && line === 1)).toBe(true);
  });

  it('leaves names outside the pages of Orbis to other widgets', () => {
    expect(checkTemplate('<module name="clock.status"/>', 'page.home').messages).toMatchObject([{ level: 'warning' }]);
    expect(checkTemplate('<module name="home.statos"/>', 'page.home').messages).toMatchObject([
      { level: 'error', fix: 'Did you mean "home.status"?' },
    ]);
  });

  it('says when a shell would lock people in', () => {
    const { messages } = checkTemplate('<div>Hello</div>', 'shell');
    expect(messages.filter(({ level }) => level === 'error').map(({ message }) => message)).toEqual([
      'The slot "windows" is missing.',
      'This shell has no way to open the pages of Orbis.',
    ]);
  });

  it('lets a theme be something else than a desktop', () => {
    const console = `<div class="screen">
      <slot name="windows"/><slot name="messages"/>
      <repeat items="results" limit="9"><part name="start.item">{title} {detail}</part></repeat>
      <span>{server.name}$</span><part name="search.field"/>
      <part name="button" action="orbis-look">exit</part>
    </div>`;
    expect(checkTemplate(console, 'shell').messages.filter(({ level }) => level === 'error')).toEqual([]);
    expect(checkTemplate('<slot name="windows"/><part name="button" action="open-page" target="store">Store</part>', 'shell').messages).toMatchObject(
      [{ level: 'warning' }],
    );
  });

  it.each([
    ['window', '<part name="window.title"><part name="window.label">{window.title}</part><part name="window.controls"/></part><slot name="page"/>'],
    ['login', '<h2>{server.name}</h2><slot name="form"/>'],
    ['question', '<p>{question.title}</p><if data="question.danger"><p>{question.text}</p></if><slot name="answers"/>'],
    ['startup', '<if data="session.reason" is="logon"><scene seconds="2">Hello</scene><scene>{user.name}</scene></if>'],
    [
      'shutdown',
      `<p>{session.step}</p><if data="session.progress"><part name="progress" value="{session.progress}"/></if>
      <if data="session.progress" not><part name="progress"/></if>
      <if data="session.reason" is="suspend"><if data="session.over"><part name="power.wake"/></if></if>
      <if data="session.failed"><p>{session.problem}</p><part name="button" action="open-sentinel">Open Sentinel</part></if>`,
    ],
    ['start', '<repeat items="pinned" limit="6"><part name="start.item">{title}</part></repeat><part name="start.item" action="power">Off</part>'],
    ['start', '<if data="power.target" is="server"><p>{power.text}</p></if><part name="start.item" action="power">{power.title}</part>'],
    ['menu.desktop', '<part name="menu.item" action="power">{power.title}</part>'],
    ['progress', progressWindow],
    ['power', '<repeat items="choices"><p><part name="power.choice">{title}</part></p></repeat><part name="button" action="cancel">Cancel</part>'],
    [
      'power',
      `<part name="power.title">Shut down</part><slot name="choice"/><p>{choice.detail}</p>
      <part name="button" action="confirm-choice">OK</part><part name="button" action="cancel">Cancel</part>`,
    ],
    ...['', '-orbis', '-server'].map(
      (target) =>
        [
          'power',
          `<part name="power.title">{power.title}</part><part name="power.text">{power.text}</part>${[
            'log-out',
            'suspend-orbis',
            `restart${target}`,
            `turn-off${target}`,
          ]
            .map((action) => `<part name="power.choice" action="${action}">x</part>`)
            .join('')}<part name="button" action="cancel">Cancel</part>`,
        ] as const,
    ),
  ] as const)('accepts a %s template', (name, source) => {
    expect(checkTemplate(source, name).messages).toEqual([]);
  });

  it.each([
    ['window', '<slot name="page"/>', 'This window has no "window.title".'],
    ['window', '<part name="window.title"/>', 'The slot "page" is missing.'],
    ['login', '<p>{user.name}</p><slot name="form"/>', 'There is no value called "user.name" here.'],
    ['login', '<p>{server.version}</p><slot name="form"/>', 'There is no value called "server.version" here.'],
    ['login', '<part name="button" action="stop-app" target="x">x</part><slot name="form"/>', '"button" does not belong in login.html.'],
    ['login', '<repeat items="apps">{title}</repeat><slot name="form"/>', '"apps" is not known here.'],
    ['question', '<p>{question.title}</p>', 'The slot "answers" is missing.'],
    ['question', '<if data="question.danger"><slot name="answers"/></if>', 'The slot "answers" always has to be there.'],
    ['shutdown', '<scene seconds="8">a</scene><scene seconds="8">b</scene>', 'These scenes last longer than 12 seconds together.'],
    ['shutdown', '<scene seconds="900">a</scene>', 'seconds is a number from 0.2 to 12.'],
    ['shutdown', '<scene><scene>a</scene></scene>', 'A scene cannot stand inside another scene.'],
    ['shutdown', '<if data="session.reason" is="updat">x</if>', '"session.reason" is never "updat".'],
    ['shutdown', '<if data="session.reason" is="off"><part name="power.wake"/></if>', 'There is nothing to press after "off".'],
    ['shutdown', '<part name="button" action="power">x</part>', '"power" is not known here.'],
    ['shutdown', '<p>Good night</p>', 'Nothing here wakes Orbis after Suspend.'],
    ['power', '<repeat items="choices"><part name="power.choice">{title}</part></repeat>', 'Nothing here closes this box.'],
    ['power', '<slot name="choice"/><part name="button" action="cancel">Cancel</part>', 'Nothing here does what the choice shows.'],
    ['power', '<part name="button" action="confirm-choice">OK</part>', '"confirm-choice" has nothing to confirm.'],
    [
      'power',
      '<part name="power.choice" action="log-out">Log out</part><part name="button" action="cancel">Cancel</part>',
      'This box does not offer suspend-orbis, restart, turn-off.',
    ],
    ['start', '<part name="start.item" action="cancel">x</part>', '"cancel" is not known here.'],
    ['progress', progressWindow.replace('cancel-task', 'go'), '"go" is not known here.'],
    ['progress', progressWindow.replace(/<if data="task.busy">.*?<\/if>/s, ''), 'Nothing here cancels the operation.'],
    ['progress', progressWindow.replace('close-window', 'task-details'), 'Nothing here closes this window once it is over.'],
    ['page.home', '<part name="button" action="cancel-task">Cancel</part>', '"cancel-task" is not known here.'],
    ['start', '<p>{task.step}</p>', 'There is no value called "task.step" here.'],
    ['startup', '<part name="power.wake"/>', '"power.wake" does not belong in startup.html.'],
    ['startup', '<part name="progress" value=""/>', 'value="..." of "progress" is empty.'],
    ['shell', '<scene>a</scene>', '<scene> belongs in startup.html and shutdown.html.'],
    ['start', '<repeat items="apps" limit="900">{title}</repeat>', 'limit is a whole number from 1 to 60.'],
    ['start', '<part name="start.item">x</part>', '<part> needs action="...".'],
    ['start', '<repeat items="apps"><part name="start.item" action="power">x</part></repeat>', 'Here "start.item" opens its entry of the list.'],
  ] as const)('explains %s %s', (name, source, message) => {
    const { messages } = checkTemplate(source, name);
    expect(messages.map((entry) => entry.message)).toContain(message);
    expect(messages.every(({ fix }) => fix)).toBe(true);
  });

  it('never offers markup as text', () => {
    expect(checkTemplate('<p>&lt;b&gt; {server.name}</p>', 'page.home').nodes).toEqual([
      { type: 'element', tag: 'p', children: [{ type: 'text', text: ['<b> ', { value: 'server.name' }] }] },
    ]);
  });

  it('gives lines inside longer text', () => {
    expect(checkTemplate('<p>one\n two {nothing}</p>', 'page.home').messages[0]).toMatchObject({ line: 2, column: 6 });
  });
});

describe('theme.json', () => {
  it('needs four values', () => {
    expect(checkManifest('{}', 'theme').messages.map(({ message }) => message)).toEqual([
      '"api" is missing.',
      '"id" is missing.',
      '"version" is missing.',
      '"name" is missing.',
    ]);
    expect(checkManifest(minimal, 'theme')).toMatchObject({ messages: [], manifest: { id: 'plain', presentation: {} } });
  });

  it('points to the line and suggests the name', () => {
    const { messages } = checkManifest(
      '{\n  "api": 1, "id": "x", "name": "X", "version": "1.0.0",\n  "tokens": {\n    "acent": "#fff"\n  }\n}',
      'theme',
    );
    expect(messages).toMatchObject([{ line: 4, column: 5, fix: 'Did you mean "accent"?' }]);
  });

  it.each([
    ['{ "api": 1 "id": "x" }', 'A comma is missing before this.'],
    ['{ "api": 2, "id": "x", "name": "X", "version": "1.0.0" }', 'This was made for Daymoon Engine 2.0. This Orbis has 1.4.'],
    ['{ "api": "1.5", "id": "x", "name": "X", "version": "1.0.0" }', 'This was made for Daymoon Engine 1.5. This Orbis has 1.4.'],
    ['{ "api": 1.1, "id": "x", "name": "X", "version": "1.0.0" }', '"api" is the number of the Daymoon Engine.'],
    ['{ "api": 1, "id": "default", "name": "X", "version": "1.0.0" }', '"default" is a name Orbis uses itself.'],
    ['{ "api": 1, "id": "x", "name": "X\u202e", "version": "1.0.0" }', '"name" has invisible characters.'],
    ['{ "api": 1, "id": "x", "name": "X", "version": "1.0.0", "website": "javascript:alert(1)" }', 'This is not a web address.'],
    ['{ "api": 1, "id": "x", "name": "X", "version": "1.0.0", "tokens": { "accent": "red;}" } }', '"accent" is not a colour.'],
    ['{ "api": 1, "id": "x", "name": "X", "version": "1.0.0", "motion": { "window": "zoom" } }', '"window" is not a movement Orbis knows.'],
    ['{ "api": 1, "id": "x", "name": "X", "version": "1.0.0", "motion": { "window": "titlebar", "ms": 5000 } }', '"ms" is a number from 40 to 1000.'],
    ['{ "api": 1, "id": "x", "name": "X", "version": "1.0.0", "presentation": { "pages": "windows" } }', '"pages" cannot be "windows".'],
    ['{ "api": 1, "id": "x", "name": "X", "version": "1.0.0", "sounds": { "navigation": "http://x/a.mp3" } }', 'This is not a file in assets.'],
  ])('explains %s', (source, message) => {
    expect(checkManifest(source, 'theme').messages.map((entry) => entry.message)).toContain(message);
  });

  it('reads the store page the reference shows', () => {
    const page = JSON.parse(/## Store page.*\n(\{[\s\S]*?\n\})\n/.exec(referenceText())?.[1] ?? '');
    // The icon of a widget is not a picture but a name.
    for (const [kind, icon] of [
      ['theme', page.icon],
      ['widget', 'power'],
    ])
      expect(checkManifest(JSON.stringify({ ...JSON.parse(minimal), sizes: ['small'], ...page, icon }), kind as 'theme')).toMatchObject({
        manifest: {
          ...page,
          icon,
          screenshots: ['assets/desktop.webp', 'assets/phone.webp'],
          views: { 'assets/phone.webp': { on: 'phone', mode: 'dark' } },
        },
      });
    expect(checkManifest(JSON.stringify({ ...JSON.parse(minimal), ...page }), 'theme').messages).toEqual([]);
  });

  it.each([
    [{ repository: 'http://example.com' }, 'This is not a web address.'],
    [{ icon: 'https://example.com/a.png' }, 'This is not a file in assets.'],
    [{ category: 'x'.repeat(41) }, '"category" is longer than 40 characters.'],
    [{ keywords: 'blue' }, '"keywords" is a list.'],
    [{ keywords: Array.from({ length: 21 }, (_, index) => `word ${index}`) }, '"keywords" has more than 20 entries.'],
    [{ screenshots: [{ on: 'phone' }] }, 'This screenshot has no "file".'],
    [{ screenshots: [{ file: 'assets/a.png', on: 'watch' }] }, 'This is not known in "on".'],
    [{ screenshots: [{ file: 'assets/a.png', constructor: 'x' }] }, '"constructor" is not known in a screenshot.'],
  ])('explains a store page with %j', (extra, message) => {
    const { messages } = checkManifest(JSON.stringify({ ...JSON.parse(minimal), ...extra }), 'theme');
    expect(messages.map((entry) => entry.message)).toEqual([message]);
  });

  it('asks for the icon of the store page', () => {
    const files = new Map([['theme.json', bytes(minimal.replace('{', '{"icon":"assets/icon.png",'))]]);
    expect(checkFolder(files).messages).toMatchObject([{ message: 'The file "assets/icon.png" is missing.' }]);
  });

  it('reads colour schemes, wallpapers and icons in two sizes', () => {
    const sage = { id: 'sage', name: 'Sage', tokens: { accent: '#75854a' }, wallpaper: 'assets/sage.webp' };
    const source = {
      ...JSON.parse(minimal),
      wallpaper: 'assets/a.jpg',
      schemes: [sage],
      icons: { app: { small: 'assets/s.png', large: 'assets/l.png' } },
    };
    const read = (value: object) => checkManifest(JSON.stringify(value), 'theme');
    expect(read(source)).toMatchObject({
      messages: [],
      manifest: { wallpaper: 'assets/a.jpg', schemes: [{ ...sage, dark: {} }], icons: { app: { small: 'assets/s.png', large: 'assets/l.png' } } },
    });
    expect(read({ ...source, schemes: [sage, sage] }).messages).toMatchObject([{ message: '"sage" cannot be used as id here.' }]);
    expect(read({ ...source, schemes: ['sage'] }).messages).toMatchObject([{ message: '"schemes" is a group of names and values.' }]);
    expect(read({ ...source, icons: { app: { small: 'assets/s.png' } } }).messages).toMatchObject([
      { message: 'An icon in two sizes has "small" and "large".' },
    ]);
    expect(css(':root[scheme="sage"] { --bar: #000 }', { schemes: ['sage'] })).toMatchObject({
      messages: [],
      css: ':root[data-theme-scheme="sage"]{--t-bar:#000}',
    });
    expect(problems(':root[scheme="sge"] { --bar: #000 }', { schemes: ['sage'] })).toEqual(['1 theme.json has no scheme called "sge".']);
  });

  it('leaves the values of the screen to Orbis', () => {
    expect(css('[part="window"] { border-width: var(--hairline); padding-top: var(--safe-top) }')).toMatchObject({
      messages: [],
      css: expect.stringContaining('border-width:var(--orbis-hairline);padding-top:var(--orbis-safe-top)'),
    });
    expect(problems(':root { --hairline: 9px }')).toEqual(['1 "--hairline" is set by Orbis.']);
  });

  it('accepts one choice per page', () => {
    const source = JSON.stringify({ ...JSON.parse(minimal), presentation: { pages: 'window', categories: { settings: 'windows', home: 'icons' } } });
    expect(checkManifest(source, 'theme')).toMatchObject({
      messages: [],
      manifest: { presentation: { categories: { settings: 'windows', home: 'icons' } } },
    });
  });
});

it.each(['app', 'list.item', 'row', 'status'])('a partly stopped app can be told from a failed one on %s', (part) => {
  const { messages, css } = checkCss(`[part="${part}"][warning] { color: orange }`);
  expect(messages).toEqual([]);
  expect(css).toContain('[data-level="warning"]');
});

describe('hover tooltips', () => {
  const found = (css: string) => checkCss(css).messages.map(({ level, message }) => [level, message]);
  const refused = [['error', 'Orbis has no hover tooltips.']];

  it.each([':hover', ':focus-visible', ':active', '[open]:hover'])('are refused as words on %s', (state) => {
    expect(found(`[part="button"]${state}::after { content: "Close" }`)).toEqual(refused);
    expect(found(`[part="button"]${state}::after { content: "\\43 lose" }`)).toEqual(refused);
  });

  it('get a warning when words written before only become visible', () => {
    const words = '[part="button"]::after { content: "Close"; opacity: 0 }';
    expect(found(`${words} [part="button"]:hover::after { opacity: 1 }`)).toEqual([
      ['warning', 'If this shows words, it is a hover tooltip. Orbis has no hover tooltips.'],
    ]);
    expect(found(words)).toEqual([]);
  });

  it('are not confused with marks, colours and words that always show', () => {
    expect(found('[part="button"]:hover::before { content: "» " }')).toEqual([]);
    expect(found('[part="button"]::before { content: ""; opacity: 0 } [part="button"]:hover::before { opacity: 1 }')).toEqual([]);
    expect(found('[part="card"]::before { content: "New" } [part="card"]:hover { opacity: .9 }')).toEqual([]);
  });

  it('are refused as title in a template', () => {
    expect(checkTemplate('<div title="Close">x</div>', 'page.tasks').messages[0]?.fix).toContain('Orbis has no hover tooltips.');
  });
});

describe('a whole folder', () => {
  it('works with five lines', () => {
    expect(folder({ 'theme.json': minimal, 'theme.css': '[part="button"] { border-radius: 0 }' })).toMatchObject({
      ok: true,
      messages: [],
      kind: 'theme',
    });
  });

  it('connects files with each other', () => {
    const checked = folder({
      'theme.json': minimal,
      'theme.css': '.logo { background: url(assets/logo.png) } .lgo { color: red }',
      'templates/page.monitor.html': '<div class="logo">x</div>',
      'assets/logo.png': png(),
      'assets/spare.png': png(),
    });
    expect(checked.assets).toEqual(['assets/logo.png']);
    expect(checked.messages.map(({ file, message }) => `${file} ${message}`)).toEqual([
      'assets/spare.png Nothing uses this file.',
      'theme.css No template in this folder uses class="lgo".',
    ]);
  });

  it('takes a template for every page, and for the page of one app', () => {
    const { ok, messages } = folder({
      'theme.json': minimal,
      'templates/page.home.html': '<module name="home.widgets"/>',
      'templates/page.apps.html': '<module name="apps.docker"/>',
      'templates/page.app.html': '<p>{app.title}</p><module name="app.logs"/><part name="button" action="restart-app">Restart</part>',
    });
    expect(ok).toBe(true);
    expect(messages).toEqual([]);
  });

  it.each([
    [{ 'run.js': 'alert(1)' }, 'Orbis does not use this file.'],
    [{ 'assets/a.svg': '<svg onload="alert(1)"/>' }, '"onload" is not allowed in a drawing.'],
    [{ 'assets/a.png': '<html>' }, 'This is not a .png file.'],
    [{ 'assets/a.png': png(60000, 60000) }, 'This picture is 60000 × 60000 pixels.'],
    [{ 'assets/../a.png': png() }, 'The name of this file cannot be used.'],
    [{ 'assets/a.png': new Uint8Array(9 * 1024 * 1024) }, 'This file is larger than 8 MB.'],
  ])('refuses %#', (files, message) => {
    const checked = folder({ 'theme.json': minimal, ...files });
    expect(checked.ok).toBe(false);
    expect(checked.messages.map((entry) => entry.message)).toContain(message);
  });

  it('checks a widget with the same rules', () => {
    const checked = folder({
      'widget.json': JSON.stringify({
        api: 1,
        id: 'load',
        name: 'Load',
        version: '1.0.0',
        sizes: ['bar', 'small'],
        icon: 'processor',
        data: ['cpu.percent'],
      }),
      'template.html': '<p class="value">{cpu.percent}</p><part name="gauge" kind="bar" value="{cpu.percent}"/>',
      'widget.css': '.value { font-weight: 700 }',
    });
    expect(checked).toMatchObject({ ok: true, messages: [], kind: 'widget', manifest: { sizes: ['bar', 'small'] } });
    expect(checked.css).toContain('[data-widget="load"]');
  });
});

it.each(Object.entries(widgetExamples))('gives %s as an example without a mistake', (_id, files) => {
  expect(checkFolder(new Map(Object.entries(files).map(([path, text]) => [path, bytes(text)])))).toMatchObject({ ok: true, messages: [] });
});

it('shows a widget only what it asks for', () => {
  const widget = (data: string[], template: string, options = {}) =>
    checkFolder(
      new Map(
        Object.entries({ 'widget.json': JSON.stringify({ ...JSON.parse(minimal), sizes: ['bar'], data }), 'template.html': template }).map(
          ([path, text]) => [path, bytes(text)],
        ),
      ),
      options,
    );
  expect(widget(['cpu.percent'], '<p>{memory.percent}</p>').ok).toBe(false);
  expect(widget([], '<repeat items="apps">{title}</repeat>').ok).toBe(false);
  expect(widget(['apps', 'cpu.percent'], '<p>{cpu.percent}</p><repeat items="apps">{title}</repeat>').ok).toBe(true);
  expect(widget([], '<p>{tokens.used}</p>', { data: { 'tokens.used': { type: 'number' } } }).ok).toBe(true);
});

it('orders versions as the standard does', () => {
  const ordered = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.1',
    '1.10.0',
    '2.0.0',
  ];
  expect(ordered.toReversed().sort(compareVersions)).toEqual(ordered);
  expect(compareVersions('1.0.0+one', '1.0.0+two')).toBe(0);
  for (const bad of ['01.0.0', '1.0', '1.0.0-beta..2', '1.0.0-01', 'v1.0.0', '1.0.0+', `1.0.0-${'a'.repeat(60)}`])
    expect(parseVersion(bad), bad).toBeNull();
  for (const good of ['1.0.0+build.2', '1.0.0-0a.x-y', '0.0.0']) expect(parseVersion(good), good).not.toBeNull();
});

describe('the contract', () => {
  it('mentions every public name in the reference', () => {
    const text = referenceText();
    for (const name of [parts, modules, data, lists, actions, tokens, sounds].flatMap((group) => Object.keys(group))) expect(text).toContain(name);
  });

  it('follows renamed names from the version a folder was written for', () => {
    const table = [
      { api: 2, kind: 'part' as const, from: 'bar', to: 'taskbar' },
      { api: 3, kind: 'part' as const, from: 'taskbar', to: 'dock' },
    ];
    expect(currentName('part', 'bar', 1, table)).toBe('dock');
    expect(currentName('part', 'taskbar', 2, table)).toBe('dock');
    expect(currentName('part', 'taskbar', 3, table)).toBe('taskbar');
  });

  it.each([
    ['works', '1', '[part="button"] { color: red }', []],
    ['works', '"1.4"', '[part="button"] { color: red }', []],
    ['newer', '"2.5"', '[part="stardust"] { color: red }', ['This was made for Daymoon Engine 2.5. This Orbis has 2.4.']],
    ['newer', '3', '', ['This was made for Daymoon Engine 3.0. This Orbis has 2.4.']],
    ['blocked', '2', '[part="wobble"] { color: red }', ['There is no part called "wobble".']],
    ['different', '1', '[part="wobble"] { color: red } [part="button"] { color: red }', ['There is no part called "wobble".']],
  ])('%s when made for engine %s', (state, api, css, reasons) => {
    const checked = checkFolder(
      new Map([
        ['theme.json', bytes(minimal.replace('"api":1', `"api":${api}`))],
        ['theme.css', bytes(css)],
      ]),
      { here: { main: 2, minor: 4 } },
    );
    expect(checked.fit).toEqual({ state: state as 'works', reasons });
    expect(checked.ok).toBe(state === 'works' || state === 'different');
    if (state === 'newer') expect(checked.messages).toHaveLength(1);
    if (state === 'different') {
      expect(checked.css).toContain('color:red');
      expect(checked.css).not.toContain('wobble');
    }
  });

  it('leaves out a whole template of an older folder that has a part this engine does not know', () => {
    const checked = checkFolder(
      new Map([
        ['theme.json', bytes(minimal)],
        ['templates/page.tasks.html', bytes('<module name="tasks.running"/><module name="tasks.gone"/>')],
        ['templates/page.updates.html', bytes('<module name="updates.orbis"/>')],
      ]),
      { here: { main: 2, minor: 0 } },
    );
    expect(checked.fit.state).toBe('different');
    expect(Object.keys(checked.templates)).toEqual(['page.updates']);
  });

  it('refuses a dangerous file however old the folder says it is', () => {
    const files = new Map([
      ['theme.json', bytes(minimal)],
      ['run.js', bytes('alert(1)')],
    ]);
    expect(checkFolder(files, { here: { main: 2, minor: 0 } }).fit).toEqual({ state: 'blocked', reasons: ['Orbis does not use this file.'] });
  });

  it('judges a scheme in dark mode by the colours that are really shown', () => {
    const theme = (scheme: object) =>
      checkManifest(
        JSON.stringify({
          api: 1,
          id: 'hills',
          name: 'Hills',
          version: '1.0.0',
          tokens: { ink: '#000000', surface: '#ffffff' },
          dark: { ink: '#ffffff', surface: '#101010' },
          schemes: [{ id: 'sage', name: 'Sage', ...scheme }],
        }),
        'theme',
      ).messages.map(({ message }) => message);
    expect(theme({ tokens: { surface: '#e8f0e0' } })).toEqual([]);
    expect(theme({ dark: { surface: '#f0f0f0' } })).toEqual([expect.stringContaining('In dark mode "ink" is hard to read')]);
  });
});

it('says when a colour scheme changes nothing', () => {
  const theme = (scheme: object, css = '') =>
    checkFolder(
      new Map(
        Object.entries({
          'theme.json': JSON.stringify({
            ...JSON.parse(minimal),
            tokens: { accent: '#0a246a', ink: '#000000', surface: '#d4d0c8' },
            dark: { accent: '#4a86c8', ink: '#ececec', surface: '#34383f' },
            schemes: [{ id: 'sage', name: 'Sage', ...scheme }],
          }),
          'theme.css': css,
        }).map(([path, text]) => [path, bytes(text)]),
      ),
    ).messages.map(({ message }) => message);
  const night = ':root[scheme="sage"] { --bar: #060 }\n:root[dark] { --bar: #000 }';
  expect(theme({})).toEqual(['The colour scheme "Sage" changes nothing.']);
  expect(theme({}, ':root[scheme="sage"] { --bar: #060 }')).toEqual([]);
  expect(theme({ tokens: { surface: '#d0d8c0' } })).toEqual([]);
  expect(theme({ tokens: { surface: '#d0d8c0' } }, night)).toEqual(['The colour scheme "Sage" changes nothing in dark mode.']);
  expect(theme({ tokens: { surface: '#d0d8c0' }, dark: { surface: '#303a30' } }, night)).toEqual([]);
  expect(theme({ tokens: { surface: '#d0d8c0' } }, `${night}\n:root[dark][scheme="sage"] { --bar: #020 }`)).toEqual([]);
});

it('blocks broken manifests, required widget templates and unsafe rules even on a newer engine', () => {
  const here = { main: 2, minor: 0 };
  const base = JSON.parse(minimal);
  for (const files of [
    { 'theme.json': JSON.stringify({ ...base, version: undefined }) },
    { 'theme.json': JSON.stringify({ ...base, id: 'orbis' }) },
    { 'widget.json': JSON.stringify({ ...base, sizes: ['small'], data: [] }), 'template.html': '<p>{gone}</p>' },
    { 'theme.json': minimal, 'theme.css': '@import "outside.css";' },
  ]) {
    const checked = checkFolder(new Map(Object.entries(files).map(([path, text]) => [path, bytes(text)])), { here });
    expect(checked.fit.state).toBe('blocked');
  }
});

it('does not count modules or slots hidden inside a progress bar', () => {
  for (const child of ['<module name="settings.security"/>', '<slot name="more"/>']) {
    const { messages } = checkTemplate(`<part name="progress" value="{cpu.percent}"><div>${child}</div></part>${child}`, 'page.settings');
    expect(messages.map(({ message }) => message)).toEqual(['A progress bar cannot show a module or slot.']);
  }
});

it('a control that does nothing is an error, with an action or something to open it is not', () => {
  const errors = (source: string, name: 'start' | 'menu.desktop') => checkTemplate(source, name).messages.filter(({ level }) => level === 'error');
  expect(errors('<part name="menu.item">Dummy</part>', 'menu.desktop')[0]?.message).toContain('Nothing happens here');
  expect(errors('<part name="start.folder">Dummy</part>', 'start')[0]?.message).toContain('Nothing happens here');
  const inside = '<part name="menu"><part name="menu.item" action="refresh">Again</part></part>';
  expect(errors(`<part name="menu.item">More${inside}</part><part name="menu.separator"/>`, 'menu.desktop')).toEqual([]);
  expect(errors('<part name="start.folder">Programs<part name="start.flyout"><slot name="programs"/></part></part>', 'start')).toEqual([]);
});

it('the menu of an app names what it leaves out', () => {
  const { messages } = checkTemplate('<part name="menu.item" action="open-app">Open</part>', 'menu.app');
  expect(messages.map(({ level }) => level)).toEqual(['warning']);
  expect(messages[0]?.message).toContain('open-app-tab');
  expect(messages[0]?.message).not.toContain('open-app,');
});
