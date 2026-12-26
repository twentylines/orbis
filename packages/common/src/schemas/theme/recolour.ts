import { contrast, hexOf, hueDistance, lchOf, type Rgb, rgbFromLch, rgbOf } from '../colour-maths.js';
import { type Palette, type PaletteKey, type PaletteMode, paletteKeys, readableOn } from '../colour-palette.js';
import { mergeTokens, type ThemeManifest, type Tokens } from './manifest.js';
import { hasLeft, pictureFor, type ThemePicture } from './pictures.js';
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

/** Where a colour is used. A state, a chart or a button that closes something keeps what stands for itself. */
type Role = 'state' | 'ground' | 'other';
type Roles = { of: (selectors: string[], name: string) => Role; depth: number | undefined };
type Shift = (value: string, isText: boolean, role: Role, isBack?: boolean) => string;
const strong = 0.06;
const white = '#ffffff';
const red = 0.55;
const isWarm = (hue: number) => hueDistance(hue, 0.96) < 1.05;
const turnBetween = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
const goesDark = (from: Palette, to: Palette) => lchOf(rgbOf(from.surface))[0] - lchOf(rgbOf(to.surface))[0] > 0.3;
/** Where the main colour goes, and the deeper neighbour of it that a second colour becomes. */
function turnOf(from: Palette, to: Palette, second: number | undefined) {
  // White letters on a bar stay, so a colour that is only a little too pale for them makes deeper bars.
  const isMiddle = contrast(white, from.accent) >= 4.5 && contrast(white, to.accent) > 2.6;
  const bar = isMiddle ? readableOn(to.accent, [white], 4.6) : to.accent;
  const [, chroma, hue] = lchOf(rgbOf(to.accent));
  const accent = { from: lchOf(rgbOf(from.accent)), to: [lchOf(rgbOf(bar))[0], chroma, hue] as const };
  const under = accent.to[0] - 0.13;
  return {
    accent,
    bars: goesDark(from, to) && accent.to[0] > accent.from[0] ? { ...accent, to: [accent.from[0] - 0.06, chroma, hue] as const } : accent,
    isLeft: hasLeft(from.accent, to.accent),
    depth: Math.min(under < 0.27 ? accent.to[0] + 0.13 : under, 0.47) - (second ?? accent.from[0]),
    beside: accent.to[2] + Math.min(0.22, Math.max(-0.22, turnBetween(accent.to[2], 0.35))),
    strength: Math.min(1.2, accent.to[1] / Math.max(accent.from[1], strong)),
  };
}
/**
 * A theme draws most of its shades by hand. Each of them moves as the nearest colour of the palette moved, so a gradient stays
 * one. What stands for something of its own, such as red for danger, stays. A second colour, such as a green button on a blue bar,
 * only goes with the first one. With another it becomes a deeper neighbour of that.
 */
function shiftFor(from: Palette, to: Palette, second: number | undefined): Shift {
  const moves = paletteKeys.map((key) => ({ key, from: lchOf(rgbOf(from[key])), to: lchOf(rgbOf(to[key])), same: from[key] === to[key] }));
  const { accent, bars, isLeft, depth, beside, strength: other } = turnOf(from, to, second);
  const written = ([lightness, chroma, hue]: readonly [number, number, number], alpha: string) => {
    const rgb = rgbFromLch([Math.min(1, Math.max(0, lightness)), chroma, hue]);
    return alpha ? `rgb(${rgb.join(' ')} / ${alpha})` : hexOf(rgb);
  };
  if (moves.every(({ same }) => same)) return (value) => value;
  const isNight = goesDark(from, to);
  return (value, isText, role, isBack) => {
    const colour = readColour(value);
    if (!colour) return value;
    const [lightness, chroma, hue] = lchOf(colour.rgb);
    if (role === 'state' && chroma > strong && hueDistance(hue, red) < 0.45) return value;
    // The black screen behind a chart and a shadow are no ink, which would turn white.
    if (isBack && isNight && lightness < 0.3 && chroma < 0.08) return value;
    const isOther = isSecond([lightness, chroma, hue], from);
    if (isOther && isLeft)
      return role === 'state' || (role === 'other' && isWarm(hue)) ? value : written([lightness + depth, chroma * other, beside], colour.alpha);
    const away = ([l, c, h]: readonly [number, number, number]) =>
      Math.hypot(l - lightness, c * Math.cos(h) - chroma * Math.cos(hue), c * Math.sin(h) - chroma * Math.sin(hue));
    const nearest = [...moves].sort((a, b) => away(a.from) - away(b.from))[0];
    const isAccent = chroma > strong && accent.from[1] > strong && hueDistance(hue, accent.from[2]) < 0.6;
    const move =
      isAccent && nearest && away(nearest.from) > 0.02 ? { ...(isText ? accent : bars), key: 'accent', same: from.accent === to.accent } : nearest;
    if (!move) return value;
    const exact = away(move.from) < 0.002;
    // A pale tint of the old main colour becomes one of the new.
    if (isLeft && !exact && !isAccent && chroma > 0.012 && accent.from[1] > strong && hueDistance(hue, accent.from[2]) < 0.6)
      return written(
        [move.same ? lightness : lightness + move.to[0] - move.from[0], (chroma * accent.to[1]) / accent.from[1], accent.to[2]],
        colour.alpha,
      );
    // The cream of a tooltip is paper. On a dark page it is that page, not brown.
    if (role !== 'state' && !isAccent && lightness > 0.95 && chroma > 0.012 && chroma <= 0.08 && !exact && isNight) {
      const [across, along] = [Math.cos, Math.sin].map((of) => move.to[1] * of(move.to[2]) + chroma * 0.15 * of(hue)) as [number, number];
      return written([lightness + move.to[0] - move.from[0], Math.hypot(across, along), Math.atan2(along, across)], colour.alpha);
    }
    if (move.same) return value;
    if (!exact) {
      if (colour.alpha && chroma < 0.03) return value;
      if (chroma > strong && (move.from[1] < 0.03 || hueDistance(hue, move.from[2]) > 0.9)) return value;
      // White letters stand on a coloured bar, not on a page.
      if (isText && lightness > 0.9 && moves.some(({ key, from }) => key === 'text' && from[0] < 0.6)) return value;
    }
    if (exact) return written(move.to, colour.alpha);
    const strength = move.from[1] > 0.012 ? Math.min(3, move.to[1] / move.from[1]) : 1;
    const turned = turnBetween(move.from[2], hue);
    // A pale blue on a beige page is no shade of the beige. Turned along with it, it would end up brown.
    if (Math.abs(turned) > 0.9 && move.from[1] < strong)
      return written([lightness + move.to[0] - move.from[0], Math.min(chroma, 0.05), hue], colour.alpha);
    return written(
      [
        lightness + move.to[0] - move.from[0],
        Math.max(chroma * strength, chroma < 0.012 ? Math.min(move.to[1], 0.03) * 0.5 : 0),
        move.from[1] > 0.012 && move.to[1] > 0.004 ? move.to[2] + turned * (isAccent && isLeft ? 0.5 : 1) : move.to[2],
      ],
      colour.alpha,
    );
  };
}
/** Whether a colour is a strong one that none of the palette stands for. */
const isSecond = ([, chroma, hue]: readonly [number, number, number], palette: Palette) =>
  chroma > strong &&
  (['accent', 'background', 'surface', 'raised'] as const).every((key) => {
    const [, own, of] = lchOf(rgbOf(palette[key]));
    return own < strong || hueDistance(hue, of) > 0.6;
  });

const literal =
  /url\([^)]*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|var\(\s*--[-\w]+|#[\da-f]{3,8}\b|rgba?\([^()]*\)|(?<![-\w#.])(?:white|black)(?![-\w(])/gi;
const recolourBody = (body: string, shift: Shift, roleOf: (name: string) => Role) =>
  split(body, ';')
    .map((declaration) => {
      const at = declaration.indexOf(':');
      if (at < 0) return declaration;
      const name = declaration.slice(0, at).replace(/\/\*[\s\S]*?\*\//g, '');
      const isText = /^\s*(?:color|fill|--[-\w]*(?:ink|text)[-\w]*)\s*$/i.test(name);
      const isBack = /^\s*(?:background[-\w]*|(?:box-|text-)shadow|(?:backdrop-)?filter|--[-\w]*(?:back|shadow|shade)[-\w]*)\s*$/i.test(name);
      const role = roleOf(name.trim().toLowerCase());
      return declaration.slice(0, at + 1) + declaration.slice(at + 1).replace(literal, (found) => shift(found, isText, role, isBack));
    })
    .join(';');
const isDarkRule = (head: string) => /\[dark\]/.test(head.replace(/:not\([^)]*\)/g, ''));
const recolourRules = (rules: Rule[], shifts: Record<PaletteMode, Shift>, roles: Record<PaletteMode, Roles>, dark = false): Rule[] =>
  rules.map(({ head, body }) => {
    const isDark = dark || isDarkRule(head);
    if (body === null || /@font-face/i.test(head)) return { head, body };
    if (typeof body !== 'string') return { head, body: recolourRules(body, shifts, roles, isDark) };
    const mode = isDark ? 'dark' : 'light';
    const selectors = selectorsOf(head);
    return { head, body: recolourBody(body, shifts[mode], (name) => roles[mode].of(selectors, name)) };
  });

type Declaration = { name: string; value: string };
const declarations = (body: string): Declaration[] =>
  split(body.replace(/\/\*[\s\S]*?\*\//g, ''), ';').flatMap((text) => {
    const at = text.indexOf(':');
    return at < 0 ? [] : [{ name: text.slice(0, at).trim().toLowerCase(), value: text.slice(at + 1).trim() }];
  });
const isBackground = ({ name }: Declaration) => /^background(?:-color|-image)?$/.test(name);
const selectorsOf = (head: string) => split(head.replace(/\/\*[\s\S]*?\*\//g, ''), ',').map(partOf);
const partOf = (selector: string) => selector.trim().replace(/^:root(?:\[[^\]]*\]|:not\([^)]*\))*\s*/, '');
/** What a part stands in: itself without its state, then what is around it. */
function around(part: string): string {
  const [state] = /(?:\[(?!part)[^\]]*\]|::?[-\w]+(?:\([^()]*\))?)$/.exec(part) ?? [];
  if (state) return part.slice(0, -state.length).trim();
  if (/\.[^."]+"\]$/.test(part)) return part.replace(/\.[^."]+"\]$/, '"]');
  return /[\s>+~]/.test(part) ? part.replace(/[\s>+~]+[^\s>+~]*$/, '') : '';
}
type Scene = { names: Map<string, string>; behind: Map<string, string>; letters: Map<string, string> };
/** The variables of a theme and what lies behind its parts, for light and for dark. */
function scenesOf(rules: Rule[], palettes: Palettes): Record<PaletteMode, Scene> {
  const tokens = (mode: PaletteMode) => paletteKeys.map((key) => [`--${themeColourNames[key]}`, palettes[mode][key]] as const);
  const own = { light: { names: [], behind: [], letters: [] }, dark: { names: [], behind: [], letters: [] } } as Record<
    PaletteMode,
    Record<keyof Scene, (readonly [string, string])[]>
  >;
  const read = (inside: Rule[], dark: boolean) => {
    for (const { head, body } of inside) {
      const isDark = dark || isDarkRule(head);
      if (body !== null && typeof body !== 'string') read(body, isDark);
      if (typeof body !== 'string') continue;
      const { names, behind, letters } = own[isDark ? 'dark' : 'light'];
      const selectors = selectorsOf(head);
      for (const one of declarations(body)) {
        if (one.name.startsWith('--') && selectors.includes('')) names.push([one.name, one.value]);
        if (isBackground(one)) behind.push(...selectors.map((selector) => [selector, one.value] as const));
        if (one.name === 'color') letters.push(...selectors.map((selector) => [selector, one.value] as const));
      }
    }
  };
  read(rules, false);
  return {
    light: { names: new Map([...tokens('light'), ...own.light.names]), behind: new Map(own.light.behind), letters: new Map(own.light.letters) },
    dark: {
      names: new Map([...own.light.names, ...tokens('dark'), ...own.dark.names]),
      behind: new Map([...own.light.behind, ...own.dark.behind]),
      letters: new Map([...own.light.letters, ...own.dark.letters]),
    },
  };
}
/** A background without its small layers, such as a line or an arrow, which no letters stand on. */
const groundIn = (value: string) =>
  split(value, ',')
    .filter((layer) => !/\/[^/]*\bno-repeat\b/i.test(layer) || /\b100%/.test(layer.slice(layer.lastIndexOf('/'))))
    .join(',');
/** Every solid colour in a value, also behind the names of variables. */
const coloursIn = (value: string, names: Map<string, string>, depth = 0): string[] =>
  [...value.matchAll(literal)].flatMap(([found]) => {
    const name = /^var\(\s*(--[-\w]+)/.exec(found)?.[1]?.toLowerCase();
    if (name) return depth < 8 ? coloursIn(names.get(name) ?? '', names, depth + 1) : [];
    const colour = readColour(found);
    return colour && !colour.alpha ? [hexOf(colour.rgb)] : [];
  });
const states =
  /(?<![a-z])(?:error|warn(?:ing)?|success|danger|fail(?:ed)?|bad|good|busy|paused?|flash|alert|attention|running|online|offline|status|health|wake|close|led|graph|chart|plot|gauge|meter|value|fact|clock)(?![a-z])/i;
const isDisabled = /\[disabled\]|:disabled/;
/** A part without its states. */
const bare = (part: string): string => {
  const [state] = /(?:\[(?!part)[^\]]*\]|::?[-\w]+(?:\([^()]*\))?)$/.exec(part) ?? [];
  return state ? bare(part.slice(0, -state.length).trim()) : part;
};
/** Which second colours lie under letters, such as the ones of a start button, and which stand for a state. */
function rolesOf(rules: Rule[], palette: Palette, { names, behind, letters }: Scene): Roles {
  const second = (value: string) => coloursIn(value, names).filter((colour) => lchOf(rgbOf(colour))[1] > strong);
  const grounds = new Set<string>();
  const depths: number[] = [];
  for (const [part, value] of behind) {
    if (!part || states.test(part) || !letters.has(part)) continue;
    const coloured = second(value);
    const own = coloured.filter((colour) => isSecond(lchOf(rgbOf(colour)), palette));
    if (!own.length || own.length * 2 < coloured.length) continue;
    grounds.add(bare(part));
    if (bare(part) === part) depths.push(...own.map((colour) => lchOf(rgbOf(colour))[0]));
  }
  const users = new Map<string, Role[]>();
  const roleOf = (selectors: string[]): Role =>
    selectors.every((selector) => states.test(selector)) ? 'state' : selectors.some((selector) => grounds.has(bare(selector))) ? 'ground' : 'other';
  const used = (value: string, role: Role, depth = 0) => {
    for (const [, name = ''] of value.matchAll(/var\(\s*(--[-\w]+)/g)) {
      const key = name.toLowerCase();
      users.set(key, [...(users.get(key) ?? []), role]);
      if (depth < 8) used(names.get(key) ?? '', role, depth + 1);
    }
  };
  const read = (inside: Rule[]) => {
    for (const { head, body } of inside)
      if (Array.isArray(body)) read(body);
      else if (body !== null && !selectorsOf(head).includes('')) used(body, roleOf(selectorsOf(head)));
  };
  read(rules);
  return {
    depth: depths.length ? depths.reduce((sum, one) => sum + one, 0) / depths.length : undefined,
    of: (selectors, name) => {
      if (!selectors.includes('')) return roleOf(selectors);
      const found = users.get(name) ?? [];
      if (!found.length) return states.test(name) ? 'state' : 'other';
      return found.includes('ground') ? 'ground' : found.every((role) => role === 'state') ? 'state' : 'other';
    },
  };
}
/** The letters of a class that only has a background, such as the label of an icon. Another rule says which part it lies in. */
function lettersIn([own = '', ...others]: string[], scene: Scene, picture: boolean): string | undefined {
  if (others.length || !/^\.[-\w]+$/.test(own)) return undefined;
  const inside = [...scene.behind.keys(), ...scene.letters.keys()].find((part) => part.startsWith('[') && part.endsWith(` ${own}`));
  const host = inside && bare(inside.slice(0, -own.length - 1).trim());
  if (!host) return undefined;
  const found = [...scene.letters].find(([part]) => part === bare(part) && (part === host || part.startsWith(host.replace(/"\]$/, '.'))));
  const [letters] = coloursIn(found?.[1] ?? '', scene.names);
  let under: string[] = [];
  for (let part = host; !under.length && part; part = around(part)) under = coloursIn(groundIn(scene.behind.get(part) ?? ''), scene.names);
  return letters && !picture && under.length ? readableOn(letters, under, 4.5) : letters;
}
/**
 * A sign-in page is drawn in several shades of one colour, and all its letters are white. No other letters would suit each of the shades,
 * so a shade that became too close to the letters stays as deep as it was and takes only the new hue.
 */
function roomForLetters(before: Rule[], after: Rule[], was: Record<PaletteMode, Scene>, is: Record<PaletteMode, Scene>, picture: boolean): Rule[] {
  const moved = { light: new Map<string, string>(), dark: new Map<string, string>() };
  const each = (old: Rule[], next: Rule[], dark: boolean, use: (old: string, body: string, head: string, mode: PaletteMode) => string): Rule[] =>
    next.map(({ head, body }, index) => {
      const same = old[index]?.body;
      const isDark = dark || isDarkRule(head);
      if (Array.isArray(body) && Array.isArray(same)) return { head, body: each(same, body, isDark, use) };
      return { head, body: typeof body === 'string' && typeof same === 'string' ? use(same, body, head, isDark ? 'dark' : 'light') : body };
    });
  each(before, after, false, (old, body, head, mode) => {
    const lettersOf = (text: string) => declarations(text).findLast(({ name }) => name === 'color')?.value ?? '';
    // The faint letters of what cannot be pressed share one shade, which has to be seen on every page.
    const [, shade] = /^var\(\s*(--[-\w]+)\s*\)$/.exec(lettersOf(body)) ?? [];
    if (shade && selectorsOf(head).every((selector) => isDisabled.test(selector))) {
      const [[wasInk, ...wasUnder], [ink, ...under]] = [[old, was[mode].names] as const, [body, is[mode].names] as const].map(([text, names]) => [
        coloursIn(lettersOf(text), names)[0],
        ...coloursIn('var(--surface)', names),
        ...declarations(text)
          .filter(isBackground)
          .flatMap(({ value }) => coloursIn(value, names)),
      ]) as [string[], string[]];
      const isNew = wasInk !== ink || wasUnder.join() !== under.join();
      if (ink && isNew && under.some((colour) => contrast(ink, colour) < 3)) moved[mode].set(shade.toLowerCase(), readableOn(ink, under, 3));
      return body;
    }
    // Links and headings lie on a page that the rule itself does not name.
    if (shade && !declarations(body).some(isBackground)) {
      const [first, link] = [was, is].map(({ [mode]: { names } }) => coloursIn(`var(${shade})`, names)[0]);
      const [page, next] = [was, is].map(({ [mode]: { names } }) => coloursIn('var(--surface)', names)[0]);
      if (
        first &&
        link &&
        page &&
        next &&
        first !== link &&
        lchOf(rgbOf(link))[1] > 0.012 &&
        contrast(first, page) >= 4.5 &&
        contrast(link, next) < 4.5
      )
        moved[mode].set(shade.toLowerCase(), readableOn(link, [next], 4.5));
    }
    const own = declarations(body).findLast(isBackground)?.value ?? '';
    const [, label] = /^var\(\s*(--[-\w]+)\s*\)$/.exec(own) ?? [];
    const letters = label && !lettersOf(body) ? lettersIn(selectorsOf(head), picture ? was[mode] : is[mode], picture) : undefined;
    if (label && letters) {
      const [under] = coloursIn(own, is[mode].names);
      if (under && contrast(letters, under) < 4.5) moved[mode].set(label.toLowerCase(), readableOn(under, [letters], 4.5));
      return body;
    }
    const [then, now] = [lettersOf(old), lettersOf(body)].map((value) => readColour(value.replace(/\s*!important$/i, '')));
    if (!then || !now) return body;
    const [thenHex, nowHex] = [hexOf(then.rgb), hexOf(now.rgb)];
    for (const { value } of declarations(body).filter(isBackground))
      for (const [, name = ''] of value.matchAll(/var\(\s*(--[-\w]+)/g)) {
        const [first, shade] = [was, is].map((scene) => readColour(scene[mode].names.get(name.toLowerCase()) ?? ''));
        if (!first || !shade) continue;
        const least = Math.min(contrast(thenHex, hexOf(first.rgb)), 4.5);
        if (least < 3 || contrast(nowHex, hexOf(shade.rgb)) >= least) continue;
        const [lightness, strength] = lchOf(first.rgb);
        const [, chroma, hue] = lchOf(shade.rgb);
        const isGrey = lchOf(rgbOf(is[mode].names.get('--accent') ?? white))[1] < 0.04;
        const deep = hexOf(rgbFromLch([lightness, chroma < 0.012 || isGrey ? chroma : strength, hue]));
        moved[mode].set(name.toLowerCase(), readableOn(deep, [nowHex], least));
      }
    return body;
  });
  if (!moved.light.size && !moved.dark.size) return after;
  return each(before, after, false, (_, body, head, mode) =>
    split(body, ';')
      .map((text) => {
        const at = text.indexOf(':');
        const shade = selectorsOf(head).includes('') ? moved[mode].get(text.slice(0, at).trim().toLowerCase()) : undefined;
        return shade ? `${text.slice(0, at)}: ${shade}` : text;
      })
      .join(';'),
  );
}
const pictured = ['[part="desktop"]', '[part="lane"]'];
/** Whether only the wallpaper lies behind a part. */
function isOnPicture(part: string, scene: Scene): boolean {
  const own = scene.behind.get(part) ?? '';
  if (!part || pictured.includes(part) || /url\(/i.test(own) || coloursIn(own, scene.names).length) return false;
  return pictured.includes(around(part)) || isOnPicture(around(part), scene);
}
/** The letters that a part takes over from one that lies on the wallpaper. */
function lettersFromPicture(part: string, scene: Scene): string | undefined {
  if (!part) return undefined;
  const own = scene.letters.get(part);
  if (own === undefined) return lettersFromPicture(around(part), scene);
  return isOnPicture(part, scene) ? coloursIn(own, scene.names)[0] : undefined;
}
const settled = (value: string, names: Map<string, string>, depth = 0): string =>
  value.replace(/var\(\s*(--[-\w]+)\s*\)/g, (found, name) => {
    const known = names.get(name.toLowerCase());
    return known === undefined || depth > 7 ? found : settled(known, names, depth + 1);
  });
/** A picture keeps its colours, so the letters and shadows on it do as well. */
function asOnPicture(old: string, body: string, names: Map<string, string>) {
  const before = split(old, ';');
  return split(body, ';')
    .map((text, at) => (/^\s*(?:color|text-shadow|filter)\s*:/i.test(text) ? settled(before[at] ?? text, names) : text))
    .join(';');
}
/** Letters and what lies behind them can move apart from each other. Those that could be read before still can be afterwards. */
function readableRules(
  before: Rule[],
  after: Rule[],
  was: Record<PaletteMode, Scene>,
  is: Record<PaletteMode, Scene>,
  picture: boolean,
  dark = false,
): Rule[] {
  return after.map(({ head, body }, index) => {
    const old = before[index]?.body;
    const isDark = dark || isDarkRule(head);
    if (Array.isArray(body) && Array.isArray(old)) return { head, body: readableRules(old, body, was, is, picture, isDark) };
    if (typeof body !== 'string' || typeof old !== 'string') return { head, body };
    const mode = isDark ? 'dark' : 'light';
    const selectors = selectorsOf(head);
    const [selector = ''] = selectors;
    if (picture && pictured.includes(selector)) return { head, body };
    if (picture && selectors.every((one) => isOnPicture(one, was[mode]))) return { head, body: asOnPicture(old, body, was[mode].names) };
    const taken = picture && declarations(body).some(isBackground) ? lettersFromPicture(selector, was[mode]) : undefined;
    const seen = (text: string, { names, behind }: Scene) => {
      const own = declarations(text);
      const known = new Map([...names, ...own.filter(({ name }) => name.startsWith('--')).map(({ name, value }) => [name, value] as const)]);
      const letters = coloursIn(own.findLast(({ name }) => name === 'color')?.value ?? '', known);
      let under = own.filter(isBackground).flatMap(({ value }) => coloursIn(groundIn(value), known));
      for (let part = selector; !under.length && part; part = around(part)) under = coloursIn(groundIn(behind.get(part) ?? ''), names);
      return { letters: letters[0] ?? taken, under };
    };
    const [then, now] = [seen(old, was[mode]), seen(body, is[mode])];
    // What cannot be pressed may be fainter than the rest, but new colours never make it too faint to read.
    const isOff = isDisabled.test(selector) && (then.letters !== now.letters || then.under.join() !== now.under.join());
    // Letters never have to be read on every colour of a gradient or of a frame.
    const least = then.under.map((colour) => (then.letters ? Math.max(Math.min(contrast(then.letters, colour), 4.5), isOff ? 3 : 0) : 0));
    const under = now.under.filter((_, at) => (least[at] ?? 0) >= 3);
    const { letters } = now;
    if (!letters || now.under.every((colour, at) => (least[at] ?? 0) < 3 || contrast(letters, colour) >= (least[at] ?? 0))) return { head, body };
    // The letters of a window are read in its body and its bars more than on its frame.
    const { names, behind, letters: lettered } = is[mode];
    // Those of a page also in what stands beside it, such as the columns of a menu.
    const family = letters === coloursIn('var(--ink)', names)[0] && /^\[part="[^".]+/.exec(selector)?.[0];
    const parts = [...behind].filter(
      ([part]) =>
        !lettered.has(part) &&
        ((part.startsWith(selector.replace(/"\]$/, '.')) && around(part) === selector) ||
          (family && part !== selector && part.startsWith(`${family}.`))),
    );
    if (parts.some(([, value]) => coloursIn(value, names).some((colour) => contrast(letters, colour) >= 4.5))) return { head, body };
    const readable = readableOn(letters, under, isOff ? 3 : 4.5);
    if (taken) return { head, body: `${body.trimEnd().replace(/;?$/, ';')} color: ${readable};\n` };
    return {
      head,
      body: split(body, ';')
        .map((text) =>
          /^\s*color\s*:/i.test(text) ? `${text.slice(0, text.indexOf(':'))}: ${readable}${/!important/i.test(text) ? ' !important' : ''}` : text,
        )
        .join(';'),
    };
  });
}

/** Always made from the untouched texts, so that many small changes lose nothing. */
export function recolourTheme({ json, css }: Texts, from: Palettes, to: Palettes, pictures: ThemePicture[] = []): Texts {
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
  const hasPicture = Boolean(manifest.wallpaper) || tokens.background === undefined;
  const rules = rulesOf(css);
  const was = scenesOf(rules, from);
  const roles = { light: rolesOf(rules, from.light, was.light), dark: rolesOf(rules, from.dark, was.dark) };
  const shifts = { light: shiftFor(from.light, to.light, roles.light.depth), dark: shiftFor(from.dark, to.dark, roles.dark.depth) };
  const shifted = recolourRules(rules, shifts, roles);
  const recoloured = roomForLetters(rules, shifted, was, scenesOf(shifted, to), hasPicture);
  const wallpaper = typeof manifest.wallpaper === 'string' && pictureFor(pictures, manifest.wallpaper, from.light, to.light);
  return {
    json: `${JSON.stringify({ ...manifest, ...(wallpaper && { wallpaper }), tokens, ...(Object.keys(dark).length ? { dark } : {}) }, null, 2)}\n`,
    css: writeRules(readableRules(rules, recoloured, was, scenesOf(recoloured, to), hasPicture)),
  };
}

/** The same turn for the pixels of small pictures such as arrows. What is white or grey in them stays. */
export function tintOf({ css }: Pick<Texts, 'css'>, from: Palettes, to: Palettes): (rgb: Rgb) => Rgb {
  const rules = rulesOf(css);
  const { accent, isLeft, depth, beside, strength } = turnOf(from.light, to.light, rolesOf(rules, from.light, scenesOf(rules, from).light).depth);
  return (rgb) => {
    const [lightness, chroma, hue] = lchOf(rgb);
    const share = Math.min(1, chroma / strong);
    if (chroma < 0.012 || from.light.accent === to.light.accent) return rgb;
    if (accent.from[1] > strong && hueDistance(hue, accent.from[2]) < 0.6)
      return rgbFromLch([
        lightness + (accent.to[0] - accent.from[0]) * share,
        chroma * Math.min(3, accent.to[1] / accent.from[1]),
        accent.to[2] + turnBetween(accent.from[2], hue) * (isLeft ? 0.5 : 1),
      ]);
    return isLeft && !isWarm(hue) ? rgbFromLch([lightness + depth * share, chroma * strength, beside]) : rgb;
  };
}

const classOf = /^\.([-\w]+)$/;
/** The small pictures that the colour schemes of a theme exchange, by the names that a copy of it has for them. */
export function schemePictures(source: Pick<Texts, 'css'>, copy: Pick<Texts, 'css'>, templates: readonly string[]): string[] {
  const names = new Set<string>();
  const parts = new Set<string>();
  const found = new Set<string>();
  const each = (rules: Rule[], use: (selectors: string[], one: Declaration, head: string) => void) => {
    for (const { head, body } of rules)
      if (Array.isArray(body)) each(body, use);
      else if (body !== null) for (const one of declarations(body)) use(selectorsOf(head), one, head);
  };
  const isPicture = (value: string) => /url\(/i.test(value) || [...names].some((name) => new RegExp(`var\\(\\s*${name}\\s*[,)]`, 'i').test(value));
  const [own, all] = [rulesOf(copy.css), rulesOf(source.css)];
  each(all, (selectors, { name, value }, head) => {
    if (head.includes('[scheme') && selectors.includes('') && /url\(/i.test(value)) names.add(name);
  });
  each(all, (selectors, one, head) => {
    if (head.includes('[scheme') && isBackground(one) && isPicture(one.value))
      for (const part of selectors) if (part && !pictured.includes(part) && part !== '[part="wallpaper"]') parts.add(part);
  });
  each(own, (selectors, { name, value }) => {
    if (selectors.includes('') ? names.has(name) : selectors.some((part) => parts.has(part)))
      for (const [, path = ''] of value.matchAll(/url\(\s*["']?([^"')]+)/gi)) found.add(path);
  });
  const classes = [...parts].flatMap((part) => classOf.exec(part)?.[1] ?? []);
  for (const [image] of templates.join('\n').matchAll(/<img\b[^>]*>/gi)) {
    const [, path] = /\bsrc="([^"]+)"/i.exec(image) ?? [];
    const own = /\bclass="([^"]*)"/i.exec(image)?.[1]?.split(/\s+/) ?? [];
    if (path && classes.some((name) => own.includes(name))) found.add(path);
  }
  return [...found].filter((path) => /^assets\/.*\.png$/i.test(path));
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
/** The theme that a copy was made from. */
export const sourceOf = (id: string) => id.replace(copied, '');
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

/** A change of a theme with one mode, for the palette that it shows by day and by night. */
export function inBoth(change: Partial<Record<PaletteMode, Partial<Palette>>>, only: PaletteMode = 'light') {
  const colours = change[only] ?? change[only === 'light' ? 'dark' : 'light'] ?? {};
  return { light: colours, dark: colours };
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
