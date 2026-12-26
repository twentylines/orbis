import { describe, expect, it } from 'bun:test';
import { checkFolder } from './check.js';
import { themeGuideText } from './guide.js';
import { engineNeeded, type ThemeManifest } from './manifest.js';
import { limits, parts, type Engine, type TemplateName } from './registry.js';
import type { TemplateNode } from './template.js';
import { isThemeName } from './template.js';

const here: Engine = { main: 1, minor: 3 };
const newer = [
  'lane.map',
  'lane.zoom',
  'lane-tint',
  'page.lane',
  'map',
  'maps',
  'altitude',
  'soaring',
  'battery.health',
  'fly',
  'zoom',
  'stacked',
  'map.open',
  'megabytes',
  'migrate',
];
const manifest = (more: object = {}) => ({ api: '1.2', id: 'hills', name: 'Hills', version: '1.0.0', uses: { '1.4': newer }, ...more });
const png = (() => {
  const file = new Uint8Array(33);
  file.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  file.set([4], 19);
  file.set([4], 23);
  return file;
})();
const folder = (files: Record<string, string | Uint8Array>, json: object = manifest(), engine = here) =>
  checkFolder(
    new Map(
      Object.entries({ 'theme.json': JSON.stringify(json), ...files }).map(([path, value]) => [
        path,
        typeof value === 'string' ? new TextEncoder().encode(value) : value,
      ]),
    ),
    { here: engine },
  );
const errors = ({ messages }: ReturnType<typeof folder>) => messages.flatMap(({ level, message }) => (level === 'error' ? [message] : []));
const page = (template: string, name: TemplateName = 'page.home', json?: object) => {
  const checked = folder({ [`templates/${name}.html`]: template }, json);
  return { errors: errors(checked), nodes: checked.templates[name] ?? [] };
};
const same = (template: string, plain: string, name?: TemplateName) => {
  const left = page(template, name);
  expect(left.errors, template).toEqual([]);
  expect(left.nodes as TemplateNode[]).toEqual(page(plain, name).nodes);
};

describe('what an older engine leaves out', () => {
  it.each([
    ['a part with everything in it', '<p>a</p><part name="lane.map" zoom="2" icon="disk"><p>{altitude}</p></part><p>b</p>', '<p>a</p><p>b</p>'],
    ['a value in a text', '<p>Health {battery.health}</p>', '<p>Health </p>'],
    ['a value alone', '<p>{battery.health}</p>', '<p></p>'],
    ['another way to write a number', '<p>a {memory.used as megabytes}</p>', '<p>a </p>'],
    ['a list with its fields', '<div><repeat items="maps"><p>{title} {altitude}</p></repeat></div>', '<div></div>'],
    ['a button that would do something new', '<part name="button" action="fly">Fly</part><p>b</p>', '<p>b</p>'],
    ['a button to a new page', '<part name="button" action="open-page" target="map">Map</part><p>b</p>', '<p>b</p>'],
    ['a new attribute of a known part', '<part name="button" action="search" zoom="3">Find</part><p>b</p>', '<p>b</p>'],
    ['a condition', '<if data="battery.health" above="3"><p>a</p></if><p>b</p>', '<p>b</p>'],
    ['a condition on a new value of a known name', '<if data="session.reason" is="migrate"><p>a</p></if><p>b</p>', '<p>b</p>'],
    ['a module', '<module name="map.open"/><p>b</p>', '<p>b</p>'],
    [
      'a column',
      '<table items="apps"><column field="title" label="Name"/><column field="altitude" label="High"/></table>',
      '<table items="apps"><column field="title" label="Name"/></table>',
    ],
    ['a table without other columns', '<table items="apps"><column field="altitude" label="High"/></table><p>b</p>', '<p>b</p>'],
    ['tabs without other tabs', '<tabs><tab label="{battery.health}"><p>a</p></tab></tabs><p>b</p>', '<p>b</p>'],
  ])('%s', (_what, template, plain) => {
    if (template.includes('session.')) same(`<scene>${template}</scene>`, `<scene>${plain}</scene>`, 'startup');
    else same(template, plain);
  });

  it('shows the other half where a condition or a name is not met', () => {
    same('<if data="battery.health" not><p>b</p></if>', '<p>b</p>');
    same('<if uses="lane.map"><part name="lane.map"/></if><if uses="lane.map" not><p>b</p></if>', '<p>b</p>');
    same(
      '<table items="apps"><if uses="altitude" not><column field="title" label="Name"/></if></table>',
      '<table items="apps"><column field="title" label="Name"/></table>',
    );
    same('<tabs><if uses="lane.map" not><tab label="A">a</tab></if></tabs>', '<tabs><tab label="A">a</tab></tabs>');
  });

  it('keeps a menu item out whose menu is not there, and a choice without its list', () => {
    same('<part name="menu.item">More<part name="lane.map"/></part><part name="menu.separator"/>', '<part name="menu.separator"/>', 'menu.desktop');
    expect(page('<repeat items="apps" selects="first" zoom="2">{title}</repeat><chosen items="apps">{title}</chosen>').errors).toEqual([]);
  });

  it('takes the half of the newer engine once it has the names', () => {
    const uses = { '1.3': ['battery.percent', 'home.status'] };
    const other = '<if uses="home.status"><module name="home.status"/></if><if uses="home.status" not><p>b</p></if>';
    expect(page(other, 'page.home', manifest({ uses })).nodes).toEqual(page('<module name="home.status"/>').nodes);
    expect(page(other.replaceAll(' not', ''), 'page.home', manifest({ uses })).errors).toEqual([]);
  });

  it('style rules, selectors and tokens', () => {
    const css = (source: string, files: Record<string, string> = {}) => {
      const checked = folder({ 'theme.css': source, ...files });
      expect(errors(checked), source).toEqual([]);
      return checked.css;
    };
    const plain = css('[part="card"] { color: red }');
    expect(css('[part="lane.map"] { color: blue } [part="card"] { color: red }')).toBe(plain);
    expect(css('[part="card"], [part="lane.map"][active] [part="button"] { color: red }')).toBe(plain);
    expect(css('[part="card"][soaring] { color: blue } [part="card"] { color: red }')).toBe(plain);
    expect(css('[part="card"]:not([soaring]) { color: blue } [part="card"] { color: red }')).toBe(plain);
    expect(css('[part="page"][page="map"] { color: blue } [part="card"] { color: red }')).toBe(plain);
    expect(css('[part="card"] { color: red; background: var(--lane-tint) }')).toBe(plain);
    expect(
      css(':root { --lane-tint: red } @media (min-width: 9px) { [part="lane.map"] { animation: x 1s infinite } } [part="card"] { color: red }'),
    ).toBe(plain);
    expect(css('[part="card"] { color: var(--lane-tint, red) }')).toContain('var(--t-hills-lane-tint, red)');
    expect(css('.mark { color: red }', { 'templates/page.home.html': '<part name="lane.map" class="mark"/><p>a</p>' })).toContain('mark');
  });

  it('entries of theme.json, and keeps the files beside them', () => {
    const icon = { 'page.lane': 'assets/a.png' };
    const checked = folder(
      { 'assets/a.png': png, 'templates/page.lane.html': '<part name="lane.map"><img src="assets/a.png" alt="">{altitude}</part>' },
      manifest({
        tokens: { accent: '#123456', 'lane-tint': '#fff' },
        presentation: { tasks: 'stacked', zoom: 'map', open: 'click' },
        icons: icon,
        sounds: { fly: 'assets/a.mp3' },
        limits: { zoom: 3, text: 12 },
        windows: { map: { title: 'Map' } },
        motion: { window: 'soaring' },
        schemes: [{ id: 'sage', name: 'Sage', tokens: { accent: '#654321', 'lane-tint': '#000' } }],
      }),
    );
    expect(errors(checked)).toEqual(['The file "assets/a.mp3" is missing.']);
    expect(checked.assets).toEqual(['assets/a.png']);
    expect(checked.templates).toEqual({});
    expect(checked.manifest).toMatchObject({
      tokens: { accent: '#123456' },
      presentation: { open: 'click' },
      icons: {},
      limits: { text: 12 },
      windows: {},
    });
    expect(Object.keys((checked.manifest as ThemeManifest).presentation)).toEqual(['open']);
  });

  it('works, and says once what is missing', () => {
    const { fit, messages, ok } = folder({ 'theme.css': '[part="lane.map"] { color: red }' });
    expect({ ok, fit }).toEqual({ ok: true, fit: { state: 'works', reasons: [] } });
    expect(messages.map(({ level, message }) => [level, message])).toEqual([
      ['warning', expect.stringContaining('This Orbis has Daymoon Engine 1.3 and leaves out what is new in 1.4: lane.map, lane.zoom')],
    ]);
  });

  it('also where a later main version took a name away', () => {
    const checked = folder({ 'templates/page.home.html': '<part name="lane.map"/><p>a</p>' }, manifest(), { main: 2, minor: 0 });
    expect(checked.fit.state).toBe('works');
    expect(checked.templates['page.home']).toHaveLength(1);
  });
});

describe('the block itself', () => {
  const problems = (uses: unknown) => errors(folder({}, manifest({ uses })));
  it('has to name what this engine has once it reached the version', () => {
    expect(problems({ '1.3': ['window.title', 'accent', 'title', 'page.tasks', 'double-click', 'kilobytes'] })).toEqual([]);
    expect(problems({ '1.3': ['lane.map'] })).toEqual(['Daymoon Engine 1.3 has nothing called "lane.map".']);
    const used = folder({ 'theme.css': '[part="lane.map"] { color: red }' }, manifest({ uses: { '1.3': ['lane.map'] } }));
    expect(errors(used)).toContain('There is no part called "lane.map".');
    expect(Object.keys(parts).every((name) => isThemeName(name, 1))).toBe(true);
  });

  it.each([
    [[], '"uses" is a group of names and values.'],
    [{ '2.0': ['lane.map'] }, '"2.0" is not a version of Daymoon Engine 1.'],
    [{ '1': ['lane.map'] }, '"1" is not a version of Daymoon Engine 1.'],
    [{ '1.04': ['lane.map'] }, '"1.04" is not a version of Daymoon Engine 1.'],
    [{ __proto__x: ['lane.map'] }, '"__proto__x" is not a version of Daymoon Engine 1.'],
    [{ '1.4': 'lane.map' }, '"1.4" is a list.'],
    [{ '1.4': [3] }, 'This is not the name of anything in Orbis.'],
    [{ '1.4': ['a b'] }, 'This is not the name of anything in Orbis.'],
    [{ '1.4': ['*'] }, 'This is not the name of anything in Orbis.'],
    [{ '1.4': ['a'.repeat(61)] }, 'This is not the name of anything in Orbis.'],
    [{ '1.4': ['lane'], '1.5': ['lane'] }, '"lane" is written twice.'],
    [{ '1.4': Array.from({ length: limits.usedNames + 1 }, (_, index) => `n${index}`) }, `"1.4" has more than ${limits.usedNames} entries.`],
    [
      Object.fromEntries(Array.from({ length: limits.usedEngines + 1 }, (_, index) => [`1.${index + 4}`, []])),
      `"uses" has more than ${limits.usedEngines} entries.`,
    ],
  ])('refuses %j', (uses, message) => expect(problems(uses)).toContain(message));

  it('leaves unknown names outside of it as they were', () => {
    const uses = { '1.4': ['lane.map'] };
    for (const [files, message] of [
      [{ 'theme.css': '[part="wobble"] { color: red }' }, 'There is no part called "wobble".'],
      [{ 'theme.css': '[part="lane.map"] [part="wobble"] { color: red }' }, 'There is no part called "wobble".'],
      [{ 'theme.css': '[part="lane.map"][wobbling] { color: red }' }, '"lane.map" has no state called "wobbling".'],
      [{ 'templates/page.home.html': '<part name="wobble"/>' }, 'There is no part called "wobble".'],
      [{ 'templates/page.home.html': '<part name="lane.map">{wobble}</part>' }, 'There is nothing called "wobble".'],
      [
        { 'templates/page.home.html': '<part name="lane.map"><part name="button" action="wobble">a</part></part>' },
        'There is nothing called "wobble".',
      ],
      [{ 'templates/page.home.html': '<if uses="wobble">a</if>' }, '"wobble" is not in "uses" of theme.json.'],
      [{ 'templates/page.wobble.html': 'a' }, 'Orbis does not use this file.'],
    ] as const)
      expect(errors(folder(files, manifest({ uses })))).toContain(message);
    expect(errors(folder({}, manifest({ uses, tokens: { wobble: 1 } })))).toEqual(['There is no colour or size called "wobble".']);
  });

  it('requires the same minimum engine for a folder as for its store page', () => {
    const older = { main: 1, minor: 2 };
    expect(errors(folder({}, manifest(), older))).toEqual(['This was made for Daymoon Engine 1.3. This Orbis has 1.2.']);
    expect(errors(folder({}, manifest({ uses: undefined }), older))).toEqual([]);
  });

  it('tells a store which engine can read it', () => {
    expect(engineNeeded({ engine: '1.2' })).toBe('1.2');
    expect(engineNeeded({ engine: '1.2', uses: { '1.4': ['lane.map'] } })).toBe('1.3');
    expect(engineNeeded({ engine: '1.5', uses: { '1.6': ['lane.map'] } })).toBe('1.5');
  });

  it('is explained to whoever writes a theme', () => {
    expect(themeGuideText()).toContain('"uses": { "1.4": ["new.part"] }');
    const [, example = ''] = /^(<if uses="new\.part">.*)$/m.exec(themeGuideText()) ?? [];
    expect(page(example, 'page.home', manifest({ uses: { '1.4': ['new.part'] } })).nodes).toEqual(page('<p>{server.name}</p>').nodes);
  });
});
