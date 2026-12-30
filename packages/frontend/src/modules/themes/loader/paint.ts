import type { Tokens } from '@runtipi/common/schemas/theme/manifest';
import { tokens as knownTokens, type OwnLimits, type TokenName } from '@runtipi/common/schemas/theme/registry';
import { limitValues } from './own-limits';

export type Rgba = readonly [number, number, number, number];
const names = Object.keys(knownTokens) as TokenName[];
const fontName = 'orbis-theme-font';

/** Orbis adds this to every rule of a theme, so that it wins over its own. */
const raise = ':is(:root,#orbis#orbis)';
const rounded = ['button', 'field', 'select', 'menu', 'popover', 'card', 'dialog', 'question', 'window', 'notification', 'notice'];

function declarations(tokens: Tokens) {
  return names
    .flatMap((name) => {
      const value = tokens[name];
      if (value === undefined || typeof value === 'boolean') return [];
      if (name === 'font' && String(value).startsWith('assets/')) return [`--theme-font:"${fontName}",system-ui,sans-serif`];
      return [`--theme-${name}:${typeof value === 'number' ? `${value}px` : value}`];
    })
    .join(';');
}

/** The values of theme.json and of the screen as a style sheet. The one of the theme stands behind it. */
export function valueSheet(
  { light, dark }: { light: Tokens; dark: Tokens },
  asset: (path: string) => string | undefined,
  limits: OwnLimits = {},
  still = false,
) {
  const font = typeof light.font === 'string' && light.font.startsWith('assets/') ? asset(light.font) : undefined;
  return [
    font ? `@font-face{font-family:"${fontName}";src:url("${font}") format("woff2");font-display:swap}` : '',
    ':root{--orbis-text-scale:1;--orbis-hairline:1px;--orbis-safe-top:env(safe-area-inset-top,0px);--orbis-safe-right:env(safe-area-inset-right,0px);--orbis-safe-bottom:env(safe-area-inset-bottom,0px);--orbis-safe-left:env(safe-area-inset-left,0px)}',
    ...[1.25, 1.5, 1.75, 2, 2.5, 3].map((density) => `@media (min-resolution:${density}dppx){:root{--orbis-hairline:${(1 / density).toFixed(4)}px}}`),
    `:root{${declarations(light)}}`,
    `:root[data-desktop-mode="dark"]{${declarations(dark)}}`,
    light.font === undefined ? '' : ':root body,:root [data-bs-theme]{--orbis-font-ui:var(--theme-font)}',
    typeof light['font-size'] === 'number' ? `:root{font-size:calc(100% * ${light['font-size'] / 16} * var(--orbis-text-scale))}` : '',
    limitValues(limits, still),
    light.radius === undefined
      ? ''
      : `:root{--orbis-control-radius:var(--theme-radius)}${raise} :is(${rounded.map((part) => `[part~="${part}"]`).join(',')}){border-radius:var(--theme-radius)}`,
  ].join('\n');
}

const channel = (value: number) => {
  const unit = value / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
};
const luminance = ([red, green, blue]: Rgba) => 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
const contrast = (first: Rgba, second: Rgba) => {
  const [a, b] = [luminance(first), luminance(second)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};
const mix = (first: Rgba, second: Rgba, amount: number): Rgba => [
  Math.round(first[0] * (1 - amount) + second[0] * amount),
  Math.round(first[1] * (1 - amount) + second[1] * amount),
  Math.round(first[2] * (1 - amount) + second[2] * amount),
  1,
];
const black: Rgba = [20, 23, 28, 1];
const white: Rgba = [255, 255, 255, 1];
const readableOn = (behind: Rgba) => (contrast(white, behind) >= contrast(black, behind) ? white : black);
const css = ([red, green, blue, alpha]: Rgba) => (alpha === 1 ? `rgb(${red}, ${green}, ${blue})` : `rgba(${red}, ${green}, ${blue}, ${alpha})`);
const written = (colour: Rgba | null) => colour && css(colour);
const triple = ([red, green, blue]: Rgba) => `${red}, ${green}, ${blue}`;

/** What Orbis colours itself with, made from the few values a theme gives. What it does not give stays as chosen in Settings. */
export function paletteOf(read: (name: TokenName) => Rgba | null, glass: boolean): Record<string, string> {
  const surface = read('surface');
  const accent = read('accent');
  const background = read('background');
  const ink = read('ink') ?? (surface && readableOn(surface));
  const muted = read('muted') ?? (ink && surface && mix(ink, surface, 0.3));
  const chrome = read('chrome') ?? (accent && mix(mix(background ?? surface ?? black, accent, 0.45), [0, 0, 0, 1], 0.72));
  const focus = read('focus') ?? accent;
  const line = read('line');
  const paint: Record<string, string | null> = {
    '--desktop-base-ink': written(ink),
    '--desktop-base-muted': written(muted),
    '--desktop-base-surface': surface && css([surface[0], surface[1], surface[2], glass ? 0.96 : 1]),
    '--desktop-base-chrome': chrome && css([chrome[0], chrome[1], chrome[2], glass ? 0.86 : 1]),
    '--desktop-base-chrome-rgb': chrome && triple(chrome),
    '--desktop-base-panel-dark': chrome && css([chrome[0], chrome[1], chrome[2], glass ? 0.96 : 1]),
    '--desktop-chrome-ink': chrome && css(readableOn(chrome)),
    '--desktop-base-accent': written(accent),
    '--desktop-base-action': written(accent),
    '--desktop-base-action-rgb': accent && triple(accent),
    '--desktop-base-action-ink': accent && css(readableOn(accent)),
    '--desktop-base-preset-tint': accent && css(surface ? mix(surface, accent, 0.3) : accent),
    '--desktop-base-focus': written(focus),
    '--desktop-base-negative': written(read('danger')),
    '--desktop-base-warning': written(read('warning')),
    '--desktop-base-positive': written(read('success')),
    '--desktop-wallpaper-base': written(background),
    '--desktop-line': written(line),
    '--desktop-edge': written(line),
    '--desktop-highlight': surface && 'transparent',
    '--workspace-heading-ink': background && css(readableOn(background)),
    '--workspace-heading-shadow': background && 'transparent',
  };
  return Object.fromEntries(Object.entries(paint).filter((entry): entry is [string, string] => Boolean(entry[1])));
}

let canvas: CanvasRenderingContext2D | null | undefined;
/** Any way of writing a colour, as the browser itself understands it. */
export function readColour(value: string): Rgba | null {
  if (!value) return null;
  if (canvas === undefined) {
    const element = document.createElement('canvas');
    element.width = element.height = 1;
    canvas = element.getContext('2d', { willReadFrequently: true });
  }
  if (!canvas) return null;
  canvas.clearRect(0, 0, 1, 1);
  canvas.fillStyle = '#010203';
  canvas.fillStyle = value;
  const first = canvas.fillStyle;
  canvas.fillStyle = '#040506';
  canvas.fillStyle = value;
  if (first !== canvas.fillStyle) return null;
  canvas.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0, alpha = 255] = canvas.getImageData(0, 0, 1, 1).data;
  return [red, green, blue, Math.round((alpha / 255) * 100) / 100];
}

export function paletteNow(root: HTMLElement, glass: boolean, wallpaper?: string | null): Record<string, string> {
  const style = getComputedStyle(root);
  return {
    ...paletteOf((name) => readColour(style.getPropertyValue(`--theme-${name}`).trim()), glass),
    // Glass shows the wallpaper once more, blurred.
    ...(wallpaper === undefined ? {} : { '--orbis-wallpaper-image': wallpaper ? `url("${wallpaper}")` : 'none' }),
  };
}
/** The sheets of the theme have to be there already: its style may have changed the values of theme.json. */
export function paint(
  root: HTMLElement,
  { id, glass, wallpaper, keepsOrbis = false }: { id: string; glass: boolean; wallpaper?: string | null; keepsOrbis?: boolean },
) {
  const palette = paletteNow(root, glass, wallpaper);
  for (const [name, value] of Object.entries(palette)) root.style.setProperty(name, value);
  const mark = keepsOrbis ? 'orbisBase' : 'orbisTheme';
  delete root.dataset[keepsOrbis ? 'orbisTheme' : 'orbisBase'];
  root.dataset[mark] = id;
  if (Object.keys(palette).some((name) => name.startsWith('--desktop-base-'))) root.dataset.orbisPainted = '';
  else delete root.dataset.orbisPainted;
  // On a picture the heading keeps its white with a shadow, which can be read on any of them.
  if (wallpaper === null) root.dataset.orbisThemeHeading = 'plain';
  else delete root.dataset.orbisThemeHeading;
  return () => {
    for (const name of Object.keys(palette)) root.style.removeProperty(name);
    if (root.dataset[mark] !== id) return;
    delete root.dataset[mark];
    delete root.dataset.orbisPainted;
    delete root.dataset.orbisThemeHeading;
  };
}
