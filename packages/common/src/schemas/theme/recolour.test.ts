import { describe, expect, it } from 'bun:test';
import { contrast, hueDistance, lchOf, rgbOf } from '../colour-maths.js';
import { builtInPalettes, palettesFrom, readablePalette } from '../colour-palette.js';
import { checkFolder } from './check.js';
import { copyTheme, isThemeCopy, nameOfCopy, recolourTheme, themePalettes, themePalettesFrom } from './recolour.js';

const manifest = {
  api: 1,
  id: 'hills',
  name: 'Hills',
  version: '1.2.0',
  tokens: { accent: '#316ac5', ink: '#000', muted: '#55534a', surface: '#ece9d8', chrome: '#ece9d8', background: '#4a72cf', line: '#aca899' },
  dark: { surface: '#202020', ink: '#ffffff' },
  schemes: [
    { id: 'sage', name: 'Sage', tokens: { accent: '#667440' } },
    { id: 'pewter', name: 'Pewter', tokens: { accent: '#5a6fa8' } },
  ],
};
const css = `/* #316ac5 { stays } */
:root { --face: #ece9d8; --bar: linear-gradient(#0058e6, #3a93ff calc(1px * 2)); --bar-ink: #fff; }
:root[scheme="sage"] { --face: #eeeedd; }
:root[scheme="pewter"], :root[dark] { --face: #e6e7ee; }
@media (min-resolution: 1.5dppx) { :root[scheme="sage"] { --face: white; } :root[scheme="pewter"] { --face: black; } }
[part="wallpaper"] { background: url("assets/#316ac5.png") }
:root:not([scheme="sage"]) [part="card"] { color: #000; }
:root[dark] [part="card"] { background: #202020; }
[part="button"] { background: #316ac5; border: 1px solid #c4281a; box-shadow: 0 1px 2px rgb(0 0 0 / .4); color: #fff; }
`;
const texts = { json: JSON.stringify(manifest), css };
const usual = builtInPalettes('graphite');
const copy = (scheme: string | null) => copyTheme(texts, { id: 'hills-copy', name: 'Hills copy', scheme });
const palettes = (json: string) => themePalettes({ schemes: [], dark: {}, ...JSON.parse(json) }, null, usual);
const check = ({ json, css }: { json: string; css: string }) => {
  const files = { 'theme.json': json, 'theme.css': css.replace(/url\([^)]*\)/, 'none') };
  return checkFolder(new Map(Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text)])));
};

describe('a theme that is copied', () => {
  it('keeps the colours that are on the screen, without the other schemes', () => {
    const sage = copy('sage');
    expect(JSON.parse(sage.json)).toMatchObject({
      id: 'hills-copy',
      name: 'Hills copy',
      version: '1.2.0',
      tokens: { accent: '#667440', surface: '#ece9d8' },
    });
    expect(sage.json).not.toContain('schemes');
    expect(sage.css).not.toContain('scheme');
    expect(sage.css).toContain('#eeeedd');
    expect(sage.css).not.toContain('--face: black');
    expect(sage.css.indexOf('#eeeedd')).toBeGreaterThan(sage.css.indexOf('box-shadow'));
    expect(sage.css).not.toContain('color: #000');
  });
  it('takes the standard colours as well', () => {
    const plain = copy(null);
    expect(plain.css).not.toMatch(/scheme|#eeeedd|white/);
    expect(plain.css).toContain(':root [part="card"] { color: #000; }');
    expect(plain.css).toContain(':root[dark] { --face: #e6e7ee; }');
    expect(check(plain).messages.filter(({ level }) => level === 'error')).toEqual([]);
  });
  it('gets a name that is free', () => {
    expect(nameOfCopy({ id: 'hills', name: 'Hills' }, ['hills'])).toEqual({ id: 'hills-copy', name: 'Hills copy' });
    expect(nameOfCopy({ id: 'hills-copy', name: 'Hills copy' }, ['hills', 'hills-copy'])).toEqual({ id: 'hills-copy-2', name: 'Hills copy 2' });
    expect(isThemeCopy({ id: 'hills-copy-2', source: 'file' })).toBe(true);
    expect(isThemeCopy({ id: 'hills', source: 'file' })).toBe(false);
  });
});

it('turns the cream of a tooltip into the dark page, not into brown', () => {
  const from = palettes(texts.json);
  const night = { surface: '#1b2230', raised: '#232c3d', text: '#e8ecf4' };
  const cream = { json: texts.json, css: ':root { --tip: #ffffe1; } [part="chat.permission"] { background: var(--tip); color: #000; }' };
  const dark = recolourTheme(cream, from, { light: { ...from.light, ...night }, dark: { ...from.dark, ...night } });
  const tip = /--tip: (#[\da-f]{6})/.exec(dark.css)?.[1] ?? '';
  const [lightness, chroma, hue] = lchOf(rgbOf(tip));
  expect(lightness).toBeLessThan(0.4);
  expect(chroma).toBeLessThan(0.05);
  expect(Math.abs(hue - lchOf(rgbOf(night.surface))[2])).toBeLessThan(0.5);
  expect(contrast(tip, night.text)).toBeGreaterThan(7);
});

it('makes a dark copy without brown tints, light bars or white charts', () => {
  const from = palettes(texts.json);
  const night = { accent: '#79afff', surface: '#151d29', raised: '#202b3a', text: '#edf3fb' };
  const blue = {
    json: texts.json,
    css: ':root { --side: #d8e2f9; } [part="bar"] { background: #0058e6; color: #fff; } [part="chart.plot"] { background: #000; }',
  };
  const dark = recolourTheme(blue, from, { light: { ...from.light, ...night }, dark: { ...from.dark, ...night } }).css;
  const [side, bar, chart] = [/--side: (#[\da-f]+)/, /bar"\] \{ background: (#[\da-f]+)/, /plot"\] \{ background: (#[\da-f]+)/].map(
    (found) => found.exec(dark)?.[1] ?? '',
  ) as [string, string, string];
  expect(lchOf(rgbOf(side))[0]).toBeLessThan(0.4);
  expect(hueDistance(lchOf(rgbOf(side))[2], lchOf(rgbOf('#d8e2f9'))[2])).toBeLessThan(0.4);
  expect(contrast(bar, '#ffffff')).toBeGreaterThan(4.5);
  expect(chart).toBe('#000');
});

describe('letters of a theme that is recoloured', () => {
  const bars = `:root { --bar: linear-gradient(#0058e6, #004ac0); --bar-ink: #fff; }
[part="button"] { background: #0058e6; color: #ffffff; }
[part="bar"] { background: var(--bar); color: var(--bar-ink) }
[part="bar.title"] { background: none; color: #fff !important }
[part="bar.title"][selected]:hover { color: white }
[part="note"] { background: #ffffe1; color: #000 }`;
  const blue = { ...manifest, tokens: { ...manifest.tokens, chrome: '#0058e6' }, dark: undefined, schemes: [] };
  const plain = { json: JSON.stringify(blue), css: bars };
  const from = palettes(plain.json);
  const recolour = (change: object) => recolourTheme(plain, from, { light: { ...from.light, ...change }, dark: { ...from.dark, ...change } }).css;
  const lettersOf = (css: string, part: string) => /color: (#\w+)/.exec(css.slice(css.indexOf(`[part="${part}"]`)))?.[1] ?? '';
  it('can still be read on a button, a bar and its parts that became pale', () => {
    const css = recolour({ raised: '#ffffff' });
    for (const part of ['button', 'bar', 'bar.title']) expect(contrast(lettersOf(css, part), '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(css).toMatch(/color: #\w{6} !important/);
    expect(css).not.toContain('color: white');
    expect(css).toContain('background: #ffffe1; color: #000');
  });
  it('stay as they are on a frame, and are not judged by the bright end of a gradient', () => {
    const css = `[part="window"] { background: #7f95d6; color: #000 }
[part="window.menubar"] { background: #ffffff }
[part="title"] { background: linear-gradient(90deg, #0058e6, #a6caf0); color: #fff }`;
    const shown = (accent: string) =>
      recolourTheme({ ...plain, css }, from, { light: { ...from.light, accent, raised: accent }, dark: { ...from.dark, accent, raised: accent } })
        .css;
    expect(shown('#1d1030')).toContain('color: #000');
    expect(shown('#1d1030')).toContain('color: #fff');
    expect(lettersOf(shown('#c9b0ff'), 'title')).not.toMatch(/^#fff/);
  });
  describe('over the wallpaper', () => {
    const icons = `:root { --name: #fff; --chosen: #0058e6 }
[part="desktop"] { background: #4a72cf }
[part="desktop.icon"] { background: none; color: var(--name) }
[part="desktop.icon.label"] { text-shadow: 1px 1px 2px #000 }
[part="desktop.icon"]:hover [part="desktop.icon.label"] { color: #fff }
[part="desktop.icon"][selected] [part="desktop.icon.label"] { background: var(--chosen); text-shadow: none }`;
    const shown = (change: object, wallpaper?: string) => {
      const json = JSON.stringify({ ...blue, wallpaper });
      return recolourTheme({ json, css: icons }, from, { light: { ...from.light, ...change }, dark: { ...from.dark, ...change } }).css;
    };
    const ruleOf = (css: string, part: string) => css.slice(css.indexOf(`\n${part} {`)).split('}')[0] ?? '';
    const [name, label] = ['[part="desktop.icon"]', '[part="desktop.icon.label"]'];
    const palettes = [{ background: '#e9ddff' }, { background: '#120a1f', text: '#f3ecff' }, { raised: '#ffffff', accent: '#ffe08a' }];
    it('keep their colour and their shadow, and can be read on what is selected', () => {
      for (const change of palettes) {
        const css = shown(change, 'assets/sky.webp');
        expect(ruleOf(css, name)).toMatch(/color: #fff\b/);
        expect(ruleOf(css, `${name}:hover ${label}`)).toContain('color: #fff');
        expect(ruleOf(css, label)).toContain('text-shadow: 1px 1px 2px #000');
        const chosen = /--chosen: (#\w+)/.exec(css)?.[1] ?? '';
        const letters = /color: (#\w+)/.exec(ruleOf(css, `${name}[selected] ${label}`))?.[1] ?? '#ffffff';
        expect(contrast(letters, chosen)).toBeGreaterThanOrEqual(4.5);
      }
    });
    it('follow the background of a theme without a picture', () => {
      const letters = /color: (#\w+)/.exec(ruleOf(shown({ background: '#e9ddff' }), name))?.[1] ?? '';
      expect(contrast(letters, '#e9ddff')).toBeGreaterThanOrEqual(4.5);
    });
  });
  it('stay white on a sign-in page, whose shades keep their depth and take the new hue', () => {
    const css = `:root { --night: #4a72cf }
[part="login"] { color: #fff; background: var(--night) }
[part="login.form"] { color: #fff; background: none }`;
    const next = recolourTheme({ ...plain, css }, from, {
      light: { ...from.light, background: '#e9ddff' },
      dark: { ...from.dark, background: '#e9ddff' },
    }).css;
    const night = /--night: (#\w+)/.exec(next)?.[1] ?? '';
    expect(contrast('#ffffff', night)).toBeGreaterThanOrEqual(4.4);
    expect(lchOf(rgbOf(night))[1]).toBeGreaterThan(0.08);
    expect(next.match(/ color: #fff/g)).toHaveLength(2);
  });
  it('stay as they are while they can be read', () => {
    const css = recolour({ raised: '#7c1fd0' });
    expect(css).toContain('color: #ffffff');
    expect(css).toContain('color: var(--bar-ink)');
  });
});

describe('a theme that is recoloured', () => {
  const plain = copy(null);
  const from = palettes(plain.json);
  it('stays exactly the same without a change', () => {
    expect(recolourTheme(plain, from, from)).toEqual(plain);
  });
  it('moves the shades of one colour and leaves the others', () => {
    const next = recolourTheme(plain, from, { ...from, light: { ...from.light, accent: '#8030c0' } });
    expect(JSON.parse(next.json).tokens).toMatchObject({ accent: '#8030c0', surface: '#ece9d8', background: '#4a72cf' });
    expect(next.css).toContain('background: #8030c0; border: 1px solid #c4281a; box-shadow: 0 1px 2px rgb(0 0 0 / .4); color: #fff;');
    expect(next.css).toContain('/* #316ac5 { stays } */');
    expect(next.css).toContain('url("assets/#316ac5.png")');
    expect(next.css).toContain('--face: #ece9d8');
    expect(next.css).not.toMatch(/#0058e6|#3a93ff/);
  });
  it('keeps dark as it was when only light changes', () => {
    const next = recolourTheme(plain, from, { ...from, light: { ...from.light, accent: '#8030c0', surface: '#f0e0ff' } });
    expect(palettes(next.json).dark).toEqual(from.dark);
    expect(next.css).toContain(':root[dark] [part="card"] { background: #202020; }');
  });
  it('can become dark and still be read', () => {
    const dark = readablePalette(palettesFrom('#7a3cff').dark).palette;
    const next = recolourTheme(plain, from, { light: dark, dark });
    const [face] = /--face: (#\w{6})/.exec(next.css)?.slice(1) ?? [''];
    expect(contrast(face, dark.text)).toBeGreaterThan(4.5);
  });
});

it('one colour tints what a theme has coloured and leaves its greys', () => {
  const xp = {
    accent: '#316ac5',
    background: '#3a6ea5',
    surface: '#ece9d8',
    raised: '#245edb',
    text: '#000000',
    muted: '#5b5b5b',
    border: '#aca899',
  };
  const { light } = themePalettesFrom({ light: xp, dark: xp }, '#7C3AED');
  expect(light.accent).toBe('#7c3aed');
  expect([light.surface, light.text, light.muted]).toEqual([xp.surface, xp.text, xp.muted]);
  const hue = (hex: string) => lchOf(rgbOf(hex));
  for (const key of ['background', 'raised'] as const) {
    expect(Math.abs(hue(light[key])[2] - hue('#7c3aed')[2])).toBeLessThan(0.12);
    expect(Math.abs(hue(light[key])[0] - hue(xp[key])[0])).toBeLessThan(0.03);
  }
});
