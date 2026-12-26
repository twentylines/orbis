import { describe, expect, it } from 'bun:test';
import { contrast, hueDistance, lchOf, rgbOf } from '../colour-maths.js';
import { builtInPalettes } from '../colour-palette.js';
import { pictureFor, themePictures } from './pictures.js';
import { type Palettes, recolourTheme, schemePictures, themePalettes, themePalettesFrom, tintOf } from './recolour.js';

const scheme = (id: string, accent: string, background: string) => ({
  id,
  name: id,
  tokens: { accent, background },
  dark: {},
  wallpaper: `assets/${id}.webp`,
});
const manifest = {
  tokens: { accent: '#316ac5', ink: '#000000', muted: '#55534a', surface: '#ece9d8', chrome: '#ece9d8', background: '#4a72cf', line: '#aca899' },
  dark: {},
  wallpaper: 'assets/sky.webp',
  schemes: [scheme('sage', '#667440', '#66743f'), scheme('pewter', '#5a6fa8', '#616889'), scheme('pink', '#b93e75', '#a8557f')],
};
const css = `:root { --bar: linear-gradient(#5c9df6, #2459d2); --go: linear-gradient(#79c266, #358c28 50%, #1f5f17); --go-hot: #55b044; --shut: #c43614; --hot: #f9b119; --line: #35f14c; --pale: #d5e4fa; --off: #a19e8c; --link: #1f56c0; --mark: url("assets/mark.png") }
[part="taskbar"] { background: var(--bar); color: #fff }
[part="taskbar.start"] { background: var(--go); color: #fff }
[part="taskbar.start"]:hover { background: var(--go-hot) }
[part="window.button.close"] { background: var(--shut); color: #fff }
[part="button"]:hover { border-color: var(--hot) }
[part="chart.line"] { color: var(--line) }
[part="progress"][failed] { background: #1aa84c; color: #fff }
[part="start.menu"] { background: #2f70e2; color: var(--ink) }
[part="start.column"] { background: #ffffff }
[part="page.side"] { background: var(--pale) }
[part="link"] { color: var(--link) }
[part="button"][disabled] { background: #f5f4ea; color: var(--off) }`;
const from = themePalettes(manifest as Parameters<typeof themePalettes>[0], null, builtInPalettes('graphite'));
const pictures = themePictures(manifest as unknown as Parameters<typeof themePictures>[0]);
const painted = (to: Palettes) => recolourTheme({ json: JSON.stringify(manifest), css }, from, to, pictures);
const shadeOf = (text: string, name: string) => new RegExp(`--${name}: ([^;}]+)`).exec(text)?.[1] ?? '';
const coloursOf = (value: string) => (value.match(/#[\da-f]{6}/gi) ?? []).map((hex) => ({ hex, lch: lchOf(rgbOf(hex)) }));

describe('the second colour of a theme', () => {
  it('becomes a deeper neighbour of a new main colour, with white letters', () => {
    for (const colour of ['#7c3aed', '#dc2626', '#e0218a', '#ea580c', '#15803d', '#0d9488']) {
      const next = painted(themePalettesFrom(from, colour)).css;
      const [, start] = coloursOf(shadeOf(next, 'go'));
      const bar = coloursOf(shadeOf(next, 'bar'))[1];
      if (!start || !bar) throw new Error('No colours.');
      expect(hueDistance(start.lch[2], lchOf(rgbOf(colour))[2])).toBeLessThan(0.45);
      expect(bar.lch[0] - start.lch[0]).toBeGreaterThan(0.05);
      expect(contrast('#ffffff', start.hex)).toBeGreaterThanOrEqual(4.5);
      expect(coloursOf(shadeOf(next, 'go')).map(({ lch }) => lch[0])).toEqual(
        coloursOf(shadeOf(next, 'go'))
          .map(({ lch }) => lch[0])
          .sort((a, b) => b - a),
      );
      expect(shadeOf(next, 'go-hot')).not.toBe('#55b044');
      const [pale] = coloursOf(shadeOf(next, 'pale'));
      expect(hueDistance(pale?.lch[2] ?? 9, lchOf(rgbOf(colour))[2])).toBeLessThan(0.45);
      expect(next).toMatch(/\[part="taskbar"\] \{ background: var\(--bar\); color: #fff \}/);
    }
  });
  it('stays exactly as it is beside a main colour near its own', () => {
    for (const colour of ['#316ac5', '#2563eb', '#1e40af']) {
      const next = painted(themePalettesFrom(from, colour)).css;
      for (const name of ['go', 'go-hot']) expect(shadeOf(next, name)).toBe(shadeOf(css, name));
    }
  });
  it('turns grey with a grey one', () => {
    for (const { lch } of coloursOf(shadeOf(painted(themePalettesFrom(from, '#6b7280')).css, 'go'))) expect(lch[1]).toBeLessThan(0.04);
  });
  it('leaves states, charts and the button that closes something alone', () => {
    const next = painted(themePalettesFrom(from, '#7c3aed')).css;
    for (const name of ['shut', 'hot', 'line']) expect(shadeOf(next, name)).toBe(shadeOf(css, name));
    expect(next).toContain('[part="progress"][failed] { background: #1aa84c; color: #fff }');
  });
  it('keeps the red of a button that closes something beside a pink of the theme', () => {
    const pink = { ...from.light, accent: '#b93e75', background: '#a8557f' };
    const to = themePalettesFrom({ light: pink, dark: pink }, '#2563eb');
    expect(shadeOf(recolourTheme({ json: '{}', css }, { light: pink, dark: pink }, to).css, 'shut')).toBe('#c43614');
  });
  it('keeps names on the plain desktop readable on their label', () => {
    const label = `:root { --label: #26507d; --desk: #fff }
[part="desktop"] { background: var(--background) }
[part="desktop.icon.label"] { color: var(--desk) }
.label { background: var(--label) }
[part="desktop.icon"][selected] .label { background: none }`;
    const json = JSON.stringify({ ...manifest, wallpaper: undefined, schemes: [] });
    for (const background of ['#e9ddff', '#120a1f']) {
      const light = { ...from.light, accent: '#7c3aed', background };
      const next = recolourTheme({ json, css: label }, from, { light, dark: light }).css;
      const letters = /desktop\.icon\.label"\] \{ color: (#\w+)/.exec(next)?.[1] ?? '#ffffff';
      expect(contrast(letters, background)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(letters, shadeOf(next, 'label'))).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('keeps menus, links and greyed-out buttons readable', () => {
    const dark = { ...from.light, accent: '#b794ff', background: '#120a1f', surface: '#1b1030', raised: '#2a1a4a', text: '#f3ecff' };
    for (const to of [themePalettesFrom(from, '#7c3aed'), { light: dark, dark }]) {
      const next = painted(to).css;
      expect(next).toMatch(/\[part="start.menu"\] \{[^}]*color: var\(--ink\)/);
      expect(contrast(shadeOf(next, 'link'), to.light.surface)).toBeGreaterThanOrEqual(4.5);
      const off = /\[disabled\] \{ background: (#\w+)/.exec(next)?.[1] ?? '';
      if (to.light === dark) expect(contrast(shadeOf(next, 'off'), off)).toBeGreaterThanOrEqual(3);
      else expect(shadeOf(next, 'off')).toBe('#a19e8c');
    }
  });
});

describe('the wallpaper of a theme', () => {
  const chosen = (colour: string) => JSON.parse(painted(themePalettesFrom(from, colour)).json).wallpaper;
  it('is the one that fits the main colour best', () => {
    expect(['#7c3aed', '#dc2626', '#e0218a'].map(chosen)).toEqual(Array(3).fill('assets/pink.webp'));
    expect(chosen('#15803d')).toBe('assets/sage.webp');
    expect(chosen('#6b7280')).toBe('assets/pewter.webp');
    expect(chosen('#2563eb')).toBe('assets/sky.webp');
  });
  it('is the same one, whichever scheme the copy was made from', () => {
    const light = (accent: string) => ({ ...from.light, accent });
    for (const { wallpaper, accent } of pictures) {
      expect(pictureFor(pictures, wallpaper, light(accent), light('#7c3aed'))).toBe('assets/pink.webp');
      expect(pictureFor(pictures, wallpaper, light(accent), light('#dc2626'))).toBe('assets/pink.webp');
    }
    expect(pictureFor(pictures, 'assets/pink.webp', light('#b93e75'), light('#2563eb'))).toBe('assets/sky.webp');
  });
  it('stays when nothing fits, and when it is not one of the theme', () => {
    const { light } = themePalettesFrom(from, '#dc2626');
    expect(pictureFor(pictures.slice(0, 2), 'assets/sky.webp', from.light, light)).toBe('assets/sky.webp');
    expect(pictureFor(pictures, 'assets/mine.webp', from.light, light)).toBe('assets/mine.webp');
  });
});

describe('the small pictures that schemes exchange', () => {
  const source = `:root { --fold: url("assets/fold.png"); --close: url("assets/close.png") }
:root[scheme="pink"] { --fold: url("assets/fold-pink.png"); --marks: url("assets/marks-pink.png") }
:root[scheme="pink"] .mark-go { background: var(--marks) 0 0 no-repeat }
:root[scheme="pink"] [part="wallpaper"] { background: url("assets/wall.png") }
[part="button"][round] { background: url("assets/go.png") }
:root[scheme="pink"] [part="button"][round] { background: var(--marks) }`;
  it('are found under the names of the copy', () => {
    const templates = ['<img class="picture mark-go" src="assets/go-small.png" alt=""><img class="picture" src="assets/disk.png">'];
    const copy = source
      .split('\n')
      .filter((line) => !line.includes('scheme'))
      .join('\n');
    expect(schemePictures({ css: source }, { css: copy }, templates).sort()).toEqual(['assets/fold.png', 'assets/go-small.png', 'assets/go.png']);
  });
  it('take the new hue, and white and grey stay', () => {
    const tint = tintOf({ css }, from, themePalettesFrom(from, '#7c3aed'));
    expect(hueDistance(lchOf(tint([53, 140, 40]))[2], lchOf(rgbOf('#7c3aed'))[2])).toBeLessThan(0.45);
    expect(tint([255, 255, 255])).toEqual([255, 255, 255]);
    expect(tint([249, 177, 25])).toEqual([249, 177, 25]);
    expect(tintOf({ css }, from, from)([53, 140, 40])).toEqual([53, 140, 40]);
  });
});
