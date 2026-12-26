import { hexOf, hueDistance, lchOf, type Rgb, rgbFromLch, rgbOf } from '../colour-maths.js';
import { type Palette, type PaletteKey, type PaletteMode, paletteKeys } from '../colour-palette.js';
import { mergeTokens, type ThemeManifest, type Tokens } from './manifest.js';
import type { TokenName } from './registry.js';

/** What a colour of the editor is called in theme.json. */
export const themeColourNames = {
  accent: 'accent',
  background: 'background',
  surface: 'surface',
  raised: 'chrome',
  text: 'ink',
  muted: 'muted',
  border: 'line',
} as const satisfies Record<PaletteKey, TokenName>;
export type Palettes = Record<PaletteMode, Palette>;
type Texts = { json: string; css: string };

const short = /^#([\da-f])([\da-f])([\da-f])([\da-f])?$/i;
const written = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i;
type Colour = { rgb: Rgb; alpha: string };
function readColour(value: string): Colour | null {
  if (/^white$/i.test(value)) return { rgb: [255, 255, 255], alpha: '' };
  if (/^black$/i.test(value)) return { rgb: [0, 0, 0], alpha: '' };
  const long = value.replace(short, (_, red, green, blue, alpha = '') => `#${red}${red}${green}${green}${blue}${blue}${alpha}${alpha}`);
  if (/^#(?:[\da-f]{6}|[\da-f]{8})$/i.test(long)) {
    const alpha = long.slice(7);
    return {
      rgb: rgbOf(long),
      alpha: alpha && alpha.toLowerCase() !== 'ff' ? `${Math.round((Number.parseInt(alpha, 16) / 255) * 1000) / 1000}` : '',
    };
  }
  const found = written.exec(value);
  if (!found) return null;
  const alpha = found[4] ?? '';
  return {
    rgb: [Number(found[1]), Number(found[2]), Number(found[3])],
    alpha: Number.parseFloat(alpha) === (alpha.endsWith('%') ? 100 : 1) ? '' : alpha,
  };
}
const hexOfToken = (value: unknown) => {
  const colour = typeof value === 'string' ? readColour(value.trim()) : null;
  return colour && hexOf(colour.rgb);
};

/** The colours a theme shows. What it leaves to Orbis comes from `usual`. */
export function themePalettes(manifest: Pick<ThemeManifest, 'tokens' | 'dark' | 'schemes'>, scheme: string | null, usual: Palettes): Palettes {
  const tokens = mergeTokens(manifest, scheme);
  const of = (mode: PaletteMode): Palette => {
    const shown: Tokens = mode === 'dark' ? { ...tokens.light, ...tokens.dark } : tokens.light;
    return Object.fromEntries(paletteKeys.map((key) => [key, hexOfToken(shown[themeColourNames[key]]) ?? usual[mode][key]])) as Palette;
  };
  return { light: of('light'), dark: of('dark') };
}

type Rule = { head: string; body: string | Rule[] | null };
/** Where a string, a comment or a pair of brackets that starts here ends. */
function past(css: string, at: number) {
  const mark = css[at];
  if (mark === '/' && css[at + 1] === '*') {
    const end = css.indexOf('*/', at + 2);
    return end < 0 ? css.length : end + 2;
  }
  if (mark === '"' || mark === "'") {
    let end = at + 1;
    while (end < css.length && css[end] !== mark) end += css[end] === '\\' ? 2 : 1;
    return end + 1;
  }
  return at + 1;
}
function rulesOf(css: string): Rule[] {
  const rules: Rule[] = [];
  let start = 0;
  let at = 0;
  while (at < css.length) {
    const mark = css[at];
    if (mark === ';') {
      rules.push({ head: css.slice(start, at + 1), body: null });
      start = at += 1;
    } else if (mark === '{') {
      let depth = 1;
      let end = at + 1;
      while (end < css.length && depth) {
        if (css[end] === '{') depth += 1;
        if (css[end] === '}') depth -= 1;
        end = past(css, end);
      }
      const head = css.slice(start, at);
      const inside = css.slice(at + 1, end - 1);
      rules.push({ head, body: /@(?:media|supports|layer|(?:-webkit-)?keyframes)\b/i.test(head) ? rulesOf(inside) : inside });
      start = at = end;
    } else at = past(css, at);
  }
  if (css.slice(start).trim()) rules.push({ head: css.slice(start), body: null });
  return rules;
}
const writeRules = (rules: Rule[]): string =>
  rules.map(({ head, body }) => (body === null ? head : `${head}{${typeof body === 'string' ? body : writeRules(body)}}`)).join('');

function split(text: string, mark: string) {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < text.length; at = past(text, at)) {
    if (text[at] === '(' || text[at] === '[') depth += 1;
    if (text[at] === ')' || text[at] === ']') depth -= 1;
    if (text[at] === mark && !depth) {
      parts.push(text.slice(start, at));
      start = at + 1;
    }
  }
  return [...parts, text.slice(start)];
}

type Shift = (value: string, isText: boolean) => string;
/**
 * A theme draws most of its shades by hand. Each of them moves as the nearest colour of the palette moved, so a gradient stays
 * one. What stands for something of its own, such as red for danger, stays.
 */
function shiftFor(from: Palette, to: Palette): Shift {
  const moves = paletteKeys.map((key) => ({ key, from: lchOf(rgbOf(from[key])), to: lchOf(rgbOf(to[key])), same: from[key] === to[key] }));
  const accent = moves.find(({ key }) => key === 'accent');
  if (moves.every(({ same }) => same)) return (value) => value;
  return (value, isText) => {
    const colour = readColour(value);
    if (!colour) return value;
    const [lightness, chroma, hue] = lchOf(colour.rgb);
    const away = ([l, c, h]: readonly [number, number, number]) =>
      Math.hypot(l - lightness, c * Math.cos(h) - chroma * Math.cos(hue), c * Math.sin(h) - chroma * Math.sin(hue));
    const nearest = [...moves].sort((a, b) => away(a.from) - away(b.from))[0];
    const isAccent = accent && chroma > 0.06 && accent.from[1] > 0.06 && hueDistance(hue, accent.from[2]) < 0.6;
    const move = isAccent && nearest && away(nearest.from) > 0.02 ? accent : nearest;
    if (!move || move.same) return value;
    const exact = away(move.from) < 0.002;
    if (!exact) {
      if (colour.alpha && chroma < 0.03) return value;
      if (chroma > 0.06 && (move.from[1] < 0.03 || hueDistance(hue, move.from[2]) > 0.9)) return value;
      // White letters stand on a coloured bar, not on a page.
      if (isText && lightness > 0.9 && moves.some(({ key, from }) => key === 'text' && from[0] < 0.6)) return value;
    }
    const strength = move.from[1] > 0.012 ? Math.min(3, move.to[1] / move.from[1]) : 1;
    const next = [
      Math.min(1, Math.max(0, lightness + move.to[0] - move.from[0])),
      Math.max(chroma * strength, chroma < 0.012 ? Math.min(move.to[1], 0.03) * (exact ? 1 : 0.5) : 0),
      move.from[1] > 0.012 && move.to[1] > 0.004 ? hue + move.to[2] - move.from[2] : move.to[2],
    ] as const;
    const rgb = exact ? rgbFromLch(move.to) : rgbFromLch(next);
    return colour.alpha ? `rgb(${rgb.join(' ')} / ${colour.alpha})` : hexOf(rgb);
  };
}

const literal =
  /url\([^)]*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|var\(\s*--[-\w]+|#[\da-f]{3,8}\b|rgba?\([^()]*\)|(?<![-\w#.])(?:white|black)(?![-\w(])/gi;
const recolourBody = (body: string, shift: Shift) =>
  split(body, ';')
    .map((declaration) => {
      const at = declaration.indexOf(':');
      if (at < 0) return declaration;
      const name = declaration.slice(0, at).replace(/\/\*[\s\S]*?\*\//g, '');
      const isText = /^\s*(?:color|fill|--[-\w]*(?:ink|text)[-\w]*)\s*$/i.test(name);
      return declaration.slice(0, at + 1) + declaration.slice(at + 1).replace(literal, (found) => shift(found, isText));
    })
    .join(';');
const recolourRules = (rules: Rule[], shifts: Record<PaletteMode, Shift>, dark = false): Rule[] =>
  rules.map(({ head, body }) => {
    const isDark = dark || /\[dark\]/.test(head.replace(/:not\([^)]*\)/g, ''));
    if (body === null || /@font-face/i.test(head)) return { head, body };
    return { head, body: typeof body === 'string' ? recolourBody(body, shifts[isDark ? 'dark' : 'light']) : recolourRules(body, shifts, isDark) };
  });

/** Always made from the untouched texts, so that many small changes lose nothing. */
export function recolourTheme({ json, css }: Texts, from: Palettes, to: Palettes): Texts {
  const manifest = JSON.parse(json) as Record<string, unknown> & { tokens?: Tokens; dark?: Tokens };
  const given = (mode: PaletteMode) =>
    Object.fromEntries(
      paletteKeys.flatMap((key) => (to[mode][key].toLowerCase() === from[mode][key].toLowerCase() ? [] : [[themeColourNames[key], to[mode][key]]])),
    );
  const tokens = { ...manifest.tokens, ...given('light') };
  // What dark takes over from light must not change with it.
  const inherited = Object.fromEntries(
    Object.keys(given('light')).flatMap((name) => {
      const key = paletteKeys.find((one) => themeColourNames[one] === name);
      return key && manifest.dark?.[name as TokenName] === undefined && manifest.dark ? [[name, to.dark[key]]] : [];
    }),
  );
  const dark = { ...inherited, ...manifest.dark, ...given('dark') };
  const shifts = { light: shiftFor(from.light, to.light), dark: shiftFor(from.dark, to.dark) };
  return {
    json: `${JSON.stringify({ ...manifest, tokens, ...(Object.keys(dark).length ? { dark } : {}) }, null, 2)}\n`,
    css: writeRules(recolourRules(rulesOf(css), shifts)),
  };
}

const schemeState = /\[scheme=(?:"([^"]*)"|'([^']*)'|([-\w]+))\]/;
const otherSchemes = new RegExp(`:not\\(\\s*${schemeState.source}\\s*\\)`, 'g');
/** Takes the rules of one colour scheme into the theme itself. Those of the others go. */
function settleScheme(rules: Rule[], scheme: string | null) {
  const base: Rule[] = [];
  const own: Rule[] = [];
  for (const { head, body } of rules) {
    if (body !== null && typeof body !== 'string') {
      const inside = settleScheme(body, scheme);
      base.push({ head, body: inside.base });
      if (inside.own.length) own.push({ head, body: inside.own });
      continue;
    }
    if (body === null || !head.includes('[scheme')) {
      base.push({ head, body });
      continue;
    }
    const plain: string[] = [];
    const chosen: string[] = [];
    for (const selector of split(head, ',')) {
      let gone = false;
      const without = selector.replace(otherSchemes, (_, a, b, c) => {
        if ((a ?? b ?? c) === scheme) gone = true;
        return '';
      });
      const named = schemeState.exec(without);
      if (gone || (named && (named[1] ?? named[2] ?? named[3]) !== scheme)) continue;
      (named ? chosen : plain).push(named ? without.replace(schemeState, '') : without);
    }
    if (plain.length) base.push({ head: plain.join(','), body });
    if (chosen.length) own.push({ head: chosen.join(','), body });
  }
  return { base, own };
}

/** A theme of its own with the colours that are on the screen now, whichever scheme they come from. */
export function copyTheme({ json, css }: Texts, { id, name, scheme }: { id: string; name: string; scheme: string | null }): Texts {
  const manifest = JSON.parse(json) as Record<string, unknown> & { tokens?: Tokens; dark?: Tokens; schemes?: ThemeManifest['schemes'] };
  const { schemes = [], ...rest } = manifest;
  const chosen = schemes.find((one) => one.id === scheme);
  const dark = { ...manifest.dark, ...chosen?.dark };
  const { base, own } = settleScheme(rulesOf(css), chosen ? scheme : null);
  const copy = {
    ...rest,
    id,
    name,
    tokens: { ...manifest.tokens, ...chosen?.tokens },
    ...(Object.keys(dark).length ? { dark } : {}),
    ...(chosen?.wallpaper ? { wallpaper: chosen.wallpaper } : {}),
  };
  return { json: `${JSON.stringify(copy, null, 2)}\n`, css: writeRules([...base, ...own]) };
}

const copied = /-copy(?:-\d+)?$/;
/** Only a copy is painted over. The theme it comes from can still be updated. */
export const isThemeCopy = ({ id, source }: { id: string; source: string }) => source === 'file' && copied.test(id);
export function nameOfCopy({ id, name }: { id: string; name: string }, taken: Iterable<string>) {
  const known = new Set(taken);
  const from = id.replace(copied, '').slice(0, 50).replace(/-+$/, '');
  const called = name
    .replace(/ copy(?: \d+)?$/, '')
    .slice(0, 50)
    .trimEnd();
  for (let count = 1; ; count += 1) {
    const next = count === 1 ? `${from}-copy` : `${from}-copy-${count}`;
    if (!known.has(next)) return { id: next, name: count === 1 ? `${called} copy` : `${called} copy ${count}` };
  }
}

/** One colour for a whole theme. What was coloured takes its hue and keeps how light it was, and what was grey stays grey. */
export function themePalettesFrom(before: Palettes, hex: string): Palettes {
  const [, chroma, hue] = lchOf(rgbOf(hex));
  const tinted = (palette: Palette): Palette => {
    const strongest = Math.max(lchOf(rgbOf(palette.accent))[1], 0.05);
    const next = paletteKeys.map((key) => {
      const [l, own] = lchOf(rgbOf(palette[key]));
      return [key, own < 0.04 ? palette[key] : hexOf(rgbFromLch([l, own * Math.min(1.5, chroma / strongest), hue]))];
    });
    return { ...(Object.fromEntries(next) as Palette), accent: hex.toLowerCase() };
  };
  return { light: tinted(before.light), dark: tinted(before.dark) };
}
