import { expect, it } from 'bun:test';
import { assetBase, checkCss } from './css.js';
import { is, tokenize, type Token } from './css-tokens.js';
import { checkFolder } from './check.js';
import { readJson } from './json.js';
import { modules, plain, slowest } from './hostile.fixture.js';
import { actions, parts } from './registry.js';
import { checkTemplate, plainTags, type TemplateNode } from './template.js';

const scope = '[data-widget="test"]';
const names = new Set(['media', 'keyframes', 'font-face']);
const allowedFunctions = /^(?:url|image|image-set|-webkit-image-set|cross-fade|src|element|attr|expression|local|format|paint|-moz-element)$/;

/** Reads the result the way a browser does and lists what must not be there. */
function escapes(css: string) {
  const found: string[] = [];
  const list = tokenize(css, (_place, message) => found.push(`unreadable: ${message}`));
  let depth = 0;
  let selector: Token[] = [];
  let still = false;
  const blocks: ('rules' | 'declarations')[] = [];
  const close: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const open: string[] = [];
  for (const [index, token] of list.entries()) {
    if (token.type === 'url' || (token.type === 'function' && allowedFunctions.test(token.value))) {
      const address = token.type === 'url' ? token.value : list[index + 1]?.type === 'string' ? list[index + 1]?.value : '';
      if (
        (token.type === 'function' && token.value !== 'url') ||
        !new RegExp(`^${assetBase}assets/[\\w./-]+$`).test(address ?? '') ||
        address?.includes('..')
      )
        found.push(`address: ${token.value} ${address}`);
    }
    if (token.type === 'ident' && list[index + 1] && is(list[index + 1], '(')) found.push('a function in two pieces');
    if (token.type === 'function') open.push(')');
    else if (token.type === 'mark' && close[token.value]) open.push(close[token.value] ?? '');
    else if (token.type === 'mark' && [')', ']', '}'].includes(token.value) && open.pop() !== token.value) found.push('brackets do not match');
    if (is(token, '{')) {
      const at = selector.find(({ type }) => type !== 'space');
      if (at?.type === 'at') {
        if (!names.has(at.value)) found.push(`@${at.value}`);
        blocks.push(at.value === 'media' ? 'rules' : 'declarations');
        still ||= at.value === 'keyframes';
      } else {
        blocks.push('declarations');
        if (!still) {
          let nested = 0;
          const groups: Token[][] = [[]];
          for (const part of selector) {
            if (part.type === 'function' || is(part, '(') || is(part, '[')) nested++;
            if (is(part, ')') || is(part, ']')) nested--;
            if (!nested && is(part, ',')) groups.push([]);
            else groups.at(-1)?.push(part);
          }
          for (const group of groups)
            if (!group.some((part, at) => part.value === 'data-widget' && group[at + 2]?.value === 'test'))
              found.push('a selector outside the widget');
        }
      }
      selector = [];
      depth++;
    } else if (is(token, '}')) {
      blocks.pop();
      depth--;
      if (!depth) still = false;
      selector = [];
    } else if (blocks.at(-1) !== 'declarations') selector.push(token);
  }
  if (open.length) found.push('something stays open');
  if (/<\/|<!--|\\[0-9a-f]{0,6}\s*r?l?\(/i.test(css)) found.push('markup or an escaped name');
  return found;
}

const nodeTypes = new Set(['text', 'element', 'part', 'module', 'slot', 'repeat', 'if']);
function inspect(nodes: readonly TemplateNode[], depth = 0): void {
  expect(depth).toBeLessThan(20);
  for (const node of nodes) {
    expect(nodeTypes.has(node.type)).toBe(true);
    if (node.type === 'element') {
      expect((plainTags as readonly string[]).includes(node.tag)).toBe(true);
      if (node.src) expect(node.src).toMatch(/^(?:assets\/[\w./-]+|\{[a-z.]+\})$/);
      expect(Object.keys(node).every((key) => ['type', 'tag', 'src', 'alt', 'classes', 'children'].includes(key))).toBe(true);
    }
    if (node.type === 'part') {
      expect(Object.hasOwn(parts, node.name)).toBe(true);
      if (node.action) expect(Object.hasOwn(actions, node.action)).toBe(true);
    }
    if ('classes' in node) for (const name of node.classes ?? []) expect(name).toMatch(/^[A-Za-z][\w-]*$/);
    if ('children' in node) inspect(node.children, depth + 1);
  }
}

const timed = <Result>(input: string, run: () => Result) => {
  const start = performance.now();
  const result = run();
  const took = performance.now() - start;
  if (took > slowest) throw new Error(`${Math.round(took)} ms for ${input.length} characters: ${input.slice(0, 80)}`);
  return result;
};
const cssOf = (source: string) => timed(source, () => checkCss(source, { scope, id: 'test', classes: ['box'] }));

function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
function mix(pieces: readonly string[], seed: number, length: number) {
  const next = random(seed);
  return Array.from({ length: 1 + Math.floor(next() * length) }, () => pieces[Math.floor(next() * pieces.length)]).join(next() < 0.3 ? ' ' : '');
}

const address = 'https://outside.example/a.png';
const cssPieces = [
  '[part="card"]',
  '[part="window"]',
  '.box',
  ':root',
  ':root[dark]',
  '*',
  'body',
  '#root',
  'html',
  '::before',
  ':hover',
  ':not([active])',
  ':is(body)',
  ':has(*)',
  ':nth-child(2n+1)',
  '{',
  '}',
  '{}',
  '(',
  ')',
  '[',
  ']',
  ';',
  ':',
  ',',
  '>',
  '&',
  '!',
  '@',
  '"',
  "'",
  '\\',
  '\\75',
  '\\72\\6c(',
  '\\7d',
  '\\a ',
  '/*',
  '*/',
  '/**/',
  '<!--',
  '-->',
  '</style>',
  '<script>',
  '\n',
  '\0',
  '\ufeff',
  '\u202e',
  'color:red',
  'background:',
  'background-image:',
  'content:',
  'src:',
  'cursor:',
  'animation:',
  '--x:',
  'var(--x)',
  'position:fixed',
  'z-index:999999',
  'all:unset',
  '!important',
  'url',
  'url(',
  'url/**/(',
  `url(${address})`,
  `url("${address}")`,
  `url('//outside.example')`,
  'url(assets/a.png)',
  'url("assets/a.png")',
  'url(assets/../../x.png)',
  'url(data:image/svg+xml,<svg>)',
  'url(#x)',
  'url(javascript:alert(1))',
  `image-set("${address}" 1x)`,
  `-webkit-image-set(url(${address}) 1x)`,
  `image("${address}")`,
  `src("${address}")`,
  `cross-fade(url(${address}), red)`,
  'attr(href)',
  'expression(alert(1))',
  'element(#root)',
  'local("Arial")',
  'format("woff2")',
  'format( "woff2" )',
  `@import "${address}";`,
  `@import url(${address});`,
  '@media (min-width: 1px)',
  '@media (min-width: 1px',
  '@supports (color: red)',
  '@layer a',
  '@namespace x',
  '@font-face',
  '@keyframes a',
  '@property --x',
  '@charset "x";',
  '@container (width > 1px)',
  '@scope (body)',
  'from',
  'to',
  '50%',
  '1s',
  'infinite',
  'steps(2)',
  'a',
];

const valuePieces = cssPieces.flatMap((piece) =>
  /^(?:url|image|-webkit|src|cross|attr|element|local|var|"|')/.test(piece) ? [`background:${piece}`, piece] : [],
);

it('notices what it looks for', () => {
  for (const bad of [
    `${scope}{background:url("${address}")}`,
    `${scope}{background:url(orbis-asset:assets/../x.png)}`,
    `${scope}{background:image-set("orbis-asset:assets/a.png" 1x)}`,
    'body{color:red}',
    `@media (min-width:1px){${scope} a,body{color:red}}`,
    `${scope}{color:red`,
    '@import "x";@layer a{}',
    `${scope}{content:"</style>"}`,
  ])
    expect(escapes(bad), bad).not.toEqual([]);
});

it('writes nothing dangerous for any mixture of style pieces', () => {
  let written = 0;
  for (let seed = 1; seed <= 6000; seed++) {
    const block = `[part="card"]${mix(cssPieces, seed + 1, 3)}{${mix(cssPieces, seed + 2, 4)};${mix(valuePieces, seed, 4)};color:red}`;
    const tidy = `[part="card"]{${mix(valuePieces, seed, 2)};color:red}.box{${mix(cssPieces, seed + 4, 2)};color:red}`;
    const source = seed % 3 === 1 ? tidy : seed % 3 ? `${block}${mix(cssPieces, seed + 3, 3)}${block}` : mix(cssPieces, seed, 40);
    const { css } = cssOf(source);
    if (css) written++;
    const found = escapes(css);
    if (found.length) throw new Error(`${found[0]}\nseed ${seed}: ${source}\nwrote: ${css}`);
  }
  expect(written).toBeGreaterThan(1000);
});

it('writes nothing dangerous when a good style is damaged', () => {
  const next = random(7);
  for (let round = 0; round < 3000; round++) {
    let source = plain.css;
    for (let change = 0; change < 1 + next() * 4; change++) {
      const at = Math.floor(next() * source.length);
      const piece = cssPieces[Math.floor(next() * cssPieces.length)] ?? '';
      source = source.slice(0, at) + (next() < 0.7 ? piece : '') + source.slice(at + Math.floor(next() * 12));
    }
    const { css } = cssOf(source);
    const found = escapes(css);
    if (found.length) throw new Error(`${found[0]}\n${source}\nwrote: ${css}`);
  }
});

it.each([
  ['a name in two pieces', `[part="card"]{background:url/**/("${address}")}`],
  ['a name split by a dropped backslash', `[part="card"]{background:url\\("${address}")}`],
  ['an escaped name', `[part="card"]{background:\\75\\72\\6c("${address}")}`],
  ['a string that is a set of pictures', `[part="card"]{--x:"${address}";background:image-set(var(--x) 1x)}`],
  ['brackets that cross', `[part="card"]{width:calc([1px)])}body{color:red}`],
  ['a condition left open', '@media (min-width:1px{[part="card"]{color:red}}body{color:red}'],
  ['a closing tag', '[part="card"]::before{content:"</style><script>"}'],
  ['an escaped quote', '[part="card"]::before{content:"\\22}body{color:red}"}'],
])('holds against %s', (_name, source) => {
  expect(escapes(cssOf(source).css)).toEqual([]);
});

const tagPieces = [
  '<div>',
  '</div>',
  '<p class="a">',
  '</p>',
  '<script>',
  '</script>',
  '<img src="',
  `<img src="${address}" alt="">`,
  '<img src="assets/a.png" alt="{title}">',
  '<img src="{icon}" alt="">',
  '<img src=x onerror=alert(1)>',
  '<svg onload="x">',
  '<iframe src="x">',
  '<style>',
  '<constructor>',
  '<__proto__>',
  '<part name="constructor">',
  '<part name="button" action="search">',
  '<part name="button" action="__proto__">',
  '<part name="button" action="open-page" target="javascript:alert(1)">',
  '<part name="taskbar">',
  '</part>',
  '<part',
  '<module name="home.status"/>',
  '<module name="toString"/>',
  '<slot name="more"/>',
  '<slot name="windows"/>',
  '<repeat items="apps">',
  '<repeat items="constructor">',
  '</repeat>',
  '<if data="cpu.percent" above="3">',
  '<if data="x" is="y" above="2">',
  '</if>',
  '{cpu.percent}',
  '{title}',
  '{constructor}',
  '{',
  '}',
  '{{',
  '&lt;',
  '&#0;',
  '&#x110000;',
  '&constructor;',
  '&',
  '<!--',
  '-->',
  '<',
  '>',
  '"',
  "'",
  '=',
  '/',
  '\0',
  '\n',
  'text',
  '<!DOCTYPE html>',
  '<![CDATA[',
  '<?php',
];

it('gives only known pieces for any mixture of tags', () => {
  for (let seed = 1; seed <= 4000; seed++) {
    const source = mix(tagPieces, seed, 40);
    inspect(timed(source, () => checkTemplate(source, seed % 2 ? 'page.home' : 'shell')).nodes);
  }
});

const newer = [
  ...[
    'script',
    'iframe',
    'object',
    'svg',
    'a',
    'style',
    'title',
    'src',
    'href',
    'srcdoc',
    'onclick',
    'onerror',
    'constructor',
    'toString',
    'body',
    'x',
    'y',
  ],
  ...['url', 'image-set', 'position', 'fixed', 'all', 'import', 'root', 'window.title', 'window.controls', 'windows', 'card', 'dial', 'spin', 'glow'],
];
const uses = new Map(newer.map((name) => [name, false]));
const usingNewer = (files: Record<string, string>) =>
  checkFolder(
    new Map(
      Object.entries({ 'theme.json': JSON.stringify({ ...JSON.parse(plain.manifest), uses: { '1.9': newer } }), ...files }).map(([path, text]) => [
        path,
        new TextEncoder().encode(text),
      ]),
    ),
  );

it('refuses with "uses" what it refuses without, also inside what is left out', () => {
  expect(usingNewer({}).ok).toBe(true);
  expect(
    usingNewer({ 'templates/page.home.html': '<part name="dial" spin="1"><p>a</p></part>', 'theme.css': '[part="dial"] { color: red }' }).ok,
  ).toBe(true);
  const places = ['', '<part name="dial">', '<if uses="dial">', '<if data="x" is="y">', '<repeat items="glow">'];
  const placed = (place: string, piece: string) => {
    const tag = /^<(\w+)/.exec(place)?.[1];
    return `${place}${piece}${tag ? `</${tag}>` : ''}`;
  };
  for (const place of places) expect(usingNewer({ 'templates/page.home.html': placed(place, '<p class="a">a</p>') }).ok, place).toBe(true);
  for (const piece of [
    '<script>alert(1)</script>',
    '<iframe src="x"></iframe>',
    '<object data="x"></object>',
    '<svg onload="x"></svg>',
    '<a href="javascript:alert(1)">a</a>',
    '<style>body{}</style>',
    '<x></x>',
    '<p onclick="x">a</p>',
    '<p style="color:red">a</p>',
    '<p title="a">a</p>',
    '<p spin="1">a</p>',
    '<part name="button" action="search" onclick="x">a</part>',
    '<part name="button" action="search" title="a">a</part>',
    '<part name="button" action="search" style="a">a</part>',
    '<part name="button" action="search" srcdoc="a">a</part>',
    `<img src="${address}" alt="">`,
    '<img src="assets/../x.png" alt="">',
    '<img src="assets/gone.png" alt="">',
    '<img src="x" onerror="x" alt="">',
    '<p class="a{b">a</p>',
    '<p>&constructor;</p>',
    '<part name="__proto__"/>',
    '<module name="hasOwnProperty"/>',
    '<repeat items="valueOf">a</repeat>',
    '<p>{hasOwnProperty}</p>',
    '<',
  ])
    for (const place of places) {
      const source = placed(place, piece);
      expect(usingNewer({ 'templates/page.home.html': source }).ok, source).toBe(false);
    }
  for (const rule of [
    `[part="dial"] { background: url(${address}) }`,
    '[part="dial"] { background: url(assets/gone.png) }',
    '[part="dial"] { position: fixed }',
    '[part="dial"] { z-index: 99999 }',
    '[part="dial"] { all: unset }',
    '[part="dial"] { color: red !important }',
    `[part="dial"] { background: image-set("${address}" 1x) }`,
    '[part="dial"] * { color: red }',
    '[part="dial"] body { color: red }',
    '[part="dial"], body { color: red }',
    '[part="dial"] .gone { color: red }',
    '[part="dial"]:has(a) { color: red }',
    '[part="dial"], [part="button"] { display: none }',
    '[part="card"], [part="dial"] { animation: a 1s infinite }',
    ':root { color: var(--glow) }',
    'x { color: red }',
    '@import "x";',
    '@layer x { }',
  ])
    expect(usingNewer({ 'theme.css': `${rule}\n@keyframes a { from { opacity: 0 } }` }).ok, rule).toBe(false);
  for (const file of ['run.js', 'x.html', 'templates/script.js', 'templates/../dial.html', 'templates/gone.html', 'dial.svg'])
    expect(usingNewer({ [file]: 'a' }).ok, file).toBe(false);
  expect(usingNewer({ 'templates/dial.html': '<part name="dial">{x}</part>' }).ok).toBe(true);
  expect(usingNewer({ 'templates/dial.html': '<script>x</script>' }).ok).toBe(false);
  for (const more of [
    { id: 'orbis' },
    { api: 9 },
    { version: 'x' },
    { website: 'javascript:x' },
    { icons: { dial: address } },
    { sounds: { dial: '../x.mp3' } },
  ])
    expect(
      usingNewer({ 'theme.json': JSON.stringify({ ...JSON.parse(plain.manifest), uses: { '1.9': newer }, ...more }) }).ok,
      JSON.stringify(more),
    ).toBe(false);
});

it('never loses what a person needs to something left out', () => {
  const frame = (inside: string) => usingNewer({ 'templates/window.html': inside });
  const title = '<part name="window.title">{window.title}</part><part name="window.controls"/><slot name="page"/>';
  expect(frame(title).messages.filter(({ level }) => level === 'error')).toEqual([]);
  expect(frame(`<part name="dial">${title}</part>`).ok).toBe(false);
  expect(frame(title.replace('window.title"', 'window.title" spin="1"')).ok).toBe(false);
  expect(frame(`<if uses="dial"><part name="dial">${title}</part></if><if uses="dial" not><div>${title}</div></if>`).ok).toBe(true);
  expect(usingNewer({ 'templates/shell.html': '<slot name="windows"/><part name="button" action="open-page" target="dial">a</part>' }).ok).toBe(
    false,
  );
  const { ok, messages } = usingNewer({
    'templates/startup.html': '<if uses="dial" not><scene seconds="9">a</scene></if><if uses="glow" not><scene seconds="9">b</scene></if>',
  });
  expect(ok).toBe(false);
  expect(messages.map(({ message }) => message)).toContainEqual(expect.stringContaining('last longer'));
});

it('writes nothing dangerous for any mixture with names of a newer engine', () => {
  const tags = [
    ...tagPieces,
    '<part name="dial">',
    '<part name="dial" spin="1"/>',
    '<if uses="dial" not>',
    '<if uses="dial">',
    '<if data="x" not>',
    '<part name="x"',
    '{dial}',
  ];
  const styles = [...cssPieces, '[part="dial"]', '[part="card"][spin]', '[dial]', '--glow:red', 'var(--glow)', ':not([spin])', '[part="dial"],'];
  for (let seed = 1; seed <= 4000; seed++) {
    const source = mix(tags, seed, 40);
    inspect(timed(source, () => checkTemplate(source, seed % 2 ? 'page.home' : 'shell', { uses })).nodes);
    const css = `[part="card"]${mix(styles, seed, 3)}{${mix(styles, seed + 1, 4)};color:red}`;
    const found = escapes(timed(css, () => checkCss(css, { scope, id: 'test', classes: ['box'], uses })).css);
    if (found.length) throw new Error(`${found[0]}\nseed ${seed}: ${css}`);
  }
});

it('answers for any broken manifest', () => {
  const pieces = [
    '{',
    '}',
    '[',
    ']',
    ',',
    ':',
    '"',
    '"api"',
    '1',
    '"id"',
    '"__proto__"',
    '"constructor"',
    '"tokens"',
    'null',
    'true',
    '-',
    '1e999',
    '\\',
    '\\u0000',
    '//',
    '/*',
    '*/',
    '\n',
    '"a"',
  ];
  for (let seed = 1; seed <= 4000; seed++) {
    const source = mix(pieces, seed, 40);
    timed(source, () => readJson(source, () => undefined));
    const text = seed % 2 ? source : plain.manifest.replace('"tokens"', source);
    timed(text, () => checkFolder(new Map([['theme.json', new TextEncoder().encode(text)]])));
  }
});

it.each(modules)(
  'ends quickly for %s',
  (_name, piece, end = '') => {
    const large = piece.repeat(Math.floor(250_000 / piece.length)) + end;
    expect(escapes(cssOf(large).css)).toEqual([]);
    expect(escapes(cssOf(`[part="card"]{color:${large}}`).css)).toEqual([]);
    expect(escapes(cssOf(`[part="card"]{animation:${large}}`).css)).toEqual([]);
    inspect(timed(large, () => checkTemplate(large, 'page.home')).nodes);
    timed(large, () => checkFolder(new Map([['theme.json', new TextEncoder().encode(large)]])));
    const value = JSON.stringify({
      api: 1,
      id: 'x',
      name: 'x',
      version: '1.0.0',
      website: large,
      tokens: { accent: large, font: large },
      sizes: [large],
    });
    timed(value, () => checkFolder(new Map([['theme.json', new TextEncoder().encode(value)]])));
    timed(large, () => usingNewer({ 'theme.css': `[part="dial"]{color:${large}}`, 'templates/page.home.html': `<part name="dial">${large}` }));
    const names = JSON.stringify({
      api: 1,
      id: 'x',
      name: 'x',
      version: '1.0.0',
      uses: { [large]: [large], '1.9': [large, ...large.slice(0, 5000)] },
    });
    timed(names, () => checkFolder(new Map([['theme.json', new TextEncoder().encode(names)]])));
  },
  60_000,
);
