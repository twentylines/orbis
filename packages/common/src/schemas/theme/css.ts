import { balanced, is, tokenize, writeTokens, type Token } from './css-tokens.js';
import { assetPath, createReport, own, untilTooMany, type Message, type Place, type Report } from './messages.js';
import {
  contractVersion,
  currentName,
  limits,
  modules,
  pages,
  partInfo,
  parts,
  shellValues,
  states,
  suggest,
  tokens as themeTokens,
} from './registry.js';
import { isPublicName, type Uses } from './uses.js';

export type CssOptions = {
  file?: string;
  api?: number;
  /** Class names the author's own templates use. */
  classes?: Iterable<string>;
  /** Files in the folder, for "this file does not exist". */
  assets?: Iterable<string>;
  /** Widgets may only paint what is inside them. */
  scope?: string;
  /** The folder's id. Names that are shared by the whole document, such as @keyframes, get it in front. */
  id?: string;
  /** Colour schemes of theme.json, for :root[scheme="name"]. */
  schemes?: Iterable<string>;
  /** "uses" of theme.json. Rules that name something of a newer engine are left out. */
  uses?: Uses;
};
export type CheckedCss = { messages: Message[]; css: string; assets: string[]; parts: string[] };

/** Stands for the address of the folder's assets until the style is delivered. */
export const assetBase = 'orbis-asset:';

const functions = new Set(
  `rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix var calc min max clamp round abs sin cos sign mod rem env
  linear-gradient radial-gradient conic-gradient repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient
  translate translatex translatey translatez translate3d scale scalex scaley scalez scale3d rotate rotatex rotatey rotatez rotate3d
  skew skewx skewy matrix matrix3d perspective cubic-bezier steps linear drop-shadow blur brightness contrast saturate grayscale sepia
  invert hue-rotate opacity polygon circle ellipse inset path shape repeat minmax fit-content scroll view`.split(/\s+/),
);
const refusedProperties: Record<string, string> = {
  all: 'Set the properties you want to change one by one.',
  behavior: 'Remove it.',
  '-moz-binding': 'Remove it.',
  'content-visibility': 'Remove it. Orbis decides what the browser may skip.',
  'will-change': 'Remove it. Orbis decides what the browser prepares.',
  container: 'Remove it. Use @media for the size of the window.',
  'container-name': 'Remove it. Use @media for the size of the window.',
  'container-type': 'Remove it. Use @media for the size of the window.',
  'view-transition-name': 'Remove it. Use transition or @keyframes.',
  'anchor-name': 'Remove it. Use position: absolute inside the part.',
  'position-anchor': 'Remove it. Use position: absolute inside the part.',
  'animation-duration': 'Write everything in one line, for example animation: slide 0.3s ease-out 2.',
  'animation-iteration-count': 'Write everything in one line, for example animation: slide 0.3s ease-out 2.',
};
const pseudoClasses = new Set([
  'hover',
  'active',
  'focus',
  'focus-visible',
  'focus-within',
  'disabled',
  'checked',
  'first-child',
  'last-child',
  'only-child',
  'empty',
  'placeholder-shown',
]);
const pseudoElements = new Set(['before', 'after', 'placeholder', 'selection', 'marker']);
const mediaFeatures = new Set([
  'width',
  'min-width',
  'max-width',
  'height',
  'min-height',
  'max-height',
  'orientation',
  'aspect-ratio',
  'min-aspect-ratio',
  'max-aspect-ratio',
  'hover',
  'pointer',
  'any-hover',
  'any-pointer',
  'prefers-reduced-motion',
  'prefers-contrast',
  'forced-colors',
  'resolution',
  'min-resolution',
  'max-resolution',
]);
const smooth = ['transform', 'translate', 'scale', 'rotate', 'opacity', 'animation-timing-function', 'offset'];
const animatable = new Set([...smooth, 'clip-path', 'background-position', 'letter-spacing', 'font-weight']);
/** Something that never stops only moves what costs a device next to nothing, and slowly. */
const calmSeconds = 4;
const endless = new Set(['progress', 'progress.bar', 'startup', 'power.wake']);
const plainOnly = new Set(['position', 'z-index', 'display', 'visibility', 'content', 'pointer-events', 'animation']);
const placed = new Set([
  'desktop',
  'topbar',
  'taskbar',
  'window',
  'window.title',
  'window.icon',
  'page',
  'page.header',
  'category',
  'desktop.icon',
  'taskbar.task',
  'start.item',
]);
/** They stand on every page, so they carry the open page and its category. */
const wholeScreen = new Set(['desktop', 'topbar', 'taskbar']);
const closing: Record<string, string> = { '{': '}', '(': ')', '[': ']' };
const raise = ':is(:root,#orbis#orbis)';

/** Orbis has its own switch for less motion and one for weak devices. */
const calmly = (selector: string) =>
  splitSelectors(selector)
    .map((one) => one.replace(raise, ':is(:root:is([data-orbis-motion="reduced"],[data-orbis-effects="low"]),#orbis#orbis)'))
    .join(',');
const splitSelectors = (selector: string) => selector.split(/,(?=:is\(:root,#orbis#orbis\))/);

const trim = (list: readonly Token[]) => {
  let start = 0;
  let end = list.length;
  while (list[start]?.type === 'space') start++;
  while (end > start && list[end - 1]?.type === 'space') end--;
  return list.slice(start, end);
};

function splitAt(list: readonly Token[], mark: string) {
  const groups: Token[][] = [[]];
  let depth = 0;
  for (const token of list) {
    if (token.type === 'function' || is(token, '(') || is(token, '[')) depth++;
    else if (is(token, ')') || is(token, ']')) depth--;
    if (!depth && is(token, mark)) groups.push([]);
    else groups.at(-1)?.push(token);
  }
  return groups.map(trim);
}

const seconds = (token: Token) =>
  token.type === 'number' && (token.unit === 's' || token.unit === 'ms') ? Number(token.value) / (token.unit === 'ms' ? 1000 : 1) : null;

export function checkCss(source: string, options: CssOptions = {}): CheckedCss {
  const messages: Message[] = [];
  const report = createReport(options.file ?? 'theme.css', messages);
  const used = new Set<string>();
  const usedParts = new Set<string>();
  if (source.length > limits.textBytes) {
    report(
      { line: 1, column: 1 },
      `The file is larger than ${limits.textBytes / 1024} KB.`,
      'Remove rules you do not use, and put pictures in assets.',
    );
    return { messages, css: '', assets: [], parts: [] };
  }
  const api = options.api ?? contractVersion;
  const context: Context = {
    report,
    api,
    classes: new Set(options.classes),
    schemes: new Set(options.schemes),
    uses: options.uses ?? new Map(),
    leftOut: false,
    assets: options.assets ? new Set(options.assets) : null,
    scope: options.scope,
    used,
    usedParts,
    prefix: /^[a-z0-9-]{1,60}$/.test(options.id ?? '') ? `t-${options.id}-` : 't-',
    keyframes: new Set(),
    fonts: new Set(),
    moving: [],
    endless: [],
    heavy: new Set(),
    words: false,
    revealed: [],
    rules: 0,
    variant: 0,
  };
  const css = untilTooMany(
    () => {
      const tokens = tokenize(source, report);
      collectNames(tokens, context);
      const rules = checkRules(tokens, context, true);
      for (const { place, names } of context.endless) {
        const heavy = names.find((name) => context.heavy.has(name));
        if (heavy)
          report(
            place,
            `"${heavy}" never stops and changes more than position, size and opacity.`,
            'Animate transform and opacity only, or give it a number of repeats.',
          );
      }
      if (context.words)
        for (const place of context.revealed)
          report(place, `If this shows words, it is a hover tooltip. ${noTooltips}`, 'Show the words all the time, or leave them out.', 'warning');
      const still = context.moving.length
        ? `\n@media (prefers-reduced-motion:reduce){${context.moving.map((rule) => `${rule}{animation:none;transition:none}`).join('')}}${context.endless.length ? `\n${context.moving.map((rule) => `${calmly(rule)}{animation:none}`).join('')}` : ''}`
        : '';
      return rules + still;
    },
    () => '',
  );
  return { messages, css, assets: [...used], parts: [...usedParts] };
}

function collectNames(list: readonly Token[], { keyframes, fonts }: Context) {
  for (const [index, token] of list.entries()) {
    if (token.type !== 'at') continue;
    const name = list[index + 2];
    if (token.value === 'keyframes' && name?.type === 'ident') keyframes.add(name.value);
    if (token.value !== 'font-face') continue;
    for (let at = index + 1; at < list.length && !is(list[at], '}'); at++) {
      if (list[at]?.type !== 'ident' || list[at]?.value.toLowerCase() !== 'font-family') continue;
      const value: Token[] = [];
      for (at++; at < list.length && !is(list[at], ';') && !is(list[at], '}'); at++) {
        const part = list[at];
        if (part && !is(part, ':')) value.push(part);
      }
      const family = familyName(trim(value));
      if (family) fonts.add(family);
      break;
    }
  }
}

/** Families are the same with or without quotes and in any case. */
function familyName(value: readonly Token[]) {
  if (value.length === 1 && value[0]?.type === 'string') return value[0].value.trim().toLowerCase();
  return value.every(({ type }) => type === 'ident' || type === 'space') ? writeTokens(value).toLowerCase() : '';
}

function away(name: string, context: Context) {
  if (context.uses.get(name) !== false) return false;
  context.leftOut = true;
  return true;
}

const pointedAt = /:(?:hover|active|focus|focus-visible)(?![\w-])[^,]*::(?:before|after)/;
const reveals = /(?:^|;)(?:opacity:(?!0(?:;|$))|visibility:visible|display:(?!none))/;
const noTooltips = 'Orbis has no hover tooltips.';

type Context = {
  report: Report;
  api: number;
  classes: Set<string>;
  schemes: Set<string>;
  uses: Uses;
  /** The selector being read names something this engine does not have. */
  leftOut: boolean;
  assets: Set<string> | null;
  scope?: string;
  used: Set<string>;
  usedParts: Set<string>;
  prefix: string;
  keyframes: Set<string>;
  fonts: Set<string>;
  /** Animations without end, checked once every @keyframes is known. */
  endless: { place: Place; names: string[] }[];
  /** Those that change more than position, size and opacity. */
  heavy: Set<string>;
  /** Selectors that move, for people who asked for less motion. */
  moving: string[];
  /** Words written by CSS, and where pointing at something shows such a piece. Together they make a hover tooltip. */
  words: boolean;
  revealed: Place[];
  rules: number;
  /** Which of the browsers' own names is being written, for parts that have several. */
  variant: number;
};

function readBlocks(list: readonly Token[], report: Report) {
  const blocks: { prelude: Token[]; body: Token[] | null; place: Place }[] = [];
  let at = 0;
  while (at < list.length) {
    while (list[at]?.type === 'space' || is(list[at], ';')) at++;
    const place = list[at];
    if (!place) break;
    const prelude: Token[] = [];
    while (at < list.length && !is(list[at], '{') && !is(list[at], ';') && !is(list[at], '}')) {
      const token = list[at++];
      if (token) prelude.push(token);
    }
    if (is(list[at], '}')) {
      report(list[at] ?? place, 'There is a } too many here.', 'Remove it.');
      at++;
      continue;
    }
    if (!is(list[at], '{')) {
      blocks.push({ prelude: trim(prelude), body: null, place });
      at++;
      continue;
    }
    const stack = ['}'];
    const body: Token[] = [];
    at++;
    while (at < list.length && stack.length) {
      const token = list[at++];
      if (!token) break;
      if (token.type === 'function') stack.push(')');
      else if (token.type === 'mark') {
        const closes = closing[token.value];
        if (closes) stack.push(closes);
        else if (token.value === stack.at(-1)) stack.pop();
        else if (token.value === '}') while (stack.length && stack.pop() !== '}');
      }
      if (stack.length) body.push(token);
    }
    if (stack.length) report(place, 'This rule is never closed.', 'Add } at its end.');
    blocks.push({ prelude: trim(prelude), body: trim(body), place });
  }
  return blocks;
}

function checkRules(list: readonly Token[], context: Context, top: boolean): string {
  const { report } = context;
  const output: string[] = [];
  for (const { prelude, body, place } of readBlocks(list, report)) {
    const first = prelude[0];
    if (++context.rules > limits.cssRules) {
      if (context.rules === limits.cssRules + 1) report(place, `There are more than ${limits.cssRules} rules.`, 'Combine rules that do the same.');
      break;
    }
    if (first?.type !== 'at') {
      if (!body) {
        report(place, 'This is not a rule.', 'Write a selector, then { property: value; }.');
        continue;
      }
      const subjects: string[] = [];
      const selector = checkSelectors(prelude, context, subjects);
      const pointed = pointedAt.test(selector?.css ?? '');
      const declarations = checkDeclarations(body, context, {
        subjects,
        rootOnly: selector?.root === true,
        pseudo: selector?.pseudo === true,
        pointed,
        absent: selector?.css === '',
      });
      if (pointed && reveals.test(declarations)) context.revealed.push(place);
      if (selector?.css && declarations) {
        const written = [selector.css];
        for (context.variant = 1; context.variant < variants(prelude, context.api); context.variant++)
          written.push(checkSelectors(prelude, context, [])?.css ?? '');
        context.variant = 0;
        for (const css of written.filter(Boolean)) {
          output.push(`${css}{${declarations}}`);
          if (/(?:^|;)(?:animation|transition)/.test(declarations)) context.moving.push(css);
        }
      }
      continue;
    }
    const condition = trim(prelude.slice(1));
    if (first.value === 'media' && body && top) {
      if (checkMedia(condition, context)) {
        const inner = checkRules(body, context, false);
        if (inner) output.push(`@media ${writeTokens(condition)}{${inner}}`);
      }
    } else if (first.value === 'keyframes' && body && top) {
      const frames = checkKeyframes(condition, body, context);
      if (frames) output.push(frames);
    } else if (first.value === 'font-face' && body && top) {
      const face = checkFontFace(body, context);
      if (face) output.push(face);
    } else if (first.value === 'import')
      report(first, '@import is not allowed.', 'Put the rules into this file. Everything a theme uses is in its own folder.');
    else report(first, `@${first.value} is not allowed here.`, 'Use @media, @keyframes or @font-face at the top level of the file.');
  }
  return output.join('\n');
}

function checkMedia(condition: Token[], { report }: Context) {
  if (!balanced(condition)) {
    report(condition[0] ?? { line: 1, column: 1 }, 'The brackets of this @media do not match.', 'Count ( and ).');
    return false;
  }
  let depth = 0;
  for (const [index, token] of condition.entries()) {
    if (token.type === 'function' || token.type === 'string' || token.type === 'url' || token.type === 'hash') {
      report(token, 'This does not belong in @media.', 'Use a size, for example @media (max-width: 700px).');
      return false;
    }
    if (is(token, '(')) depth++;
    if (is(token, ')')) depth--;
    if (token.type !== 'ident' || !depth) continue;
    const next = condition.slice(index + 1).find(({ type }) => type !== 'space');
    const previous = condition.slice(0, index).findLast(({ type }) => type !== 'space');
    if (is(previous, ':') || ['and', 'or', 'not'].includes(token.value)) continue;
    if (token.value === 'prefers-color-scheme') {
      report(token, 'The colours follow the choice made in Orbis, not the one of the device.', 'Use :root[dark] { --name: value } instead.');
      return false;
    }
    if (!mediaFeatures.has(token.value) || (next && !['mark'].includes(next.type))) {
      const near = suggest(token.value, mediaFeatures);
      report(token, `@media does not know "${token.value}" here.`, near ? `Did you mean "${near}"?` : 'Use width, height, hover or pointer.');
      return false;
    }
  }
  return true;
}

const variants = (list: readonly Token[], api: number) =>
  Math.max(
    1,
    ...list.map(({ type, value }) =>
      type === 'string' || type === 'ident' ? (partInfo(currentName('part', value, api))?.selectors?.length ?? 1) : 1,
    ),
  );

function checkSelectors(list: Token[], context: Context, subjects: string[]) {
  const { report } = context;
  const groups = splitAt(list, ',');
  if (groups.length > limits.selectorsPerRule) {
    report(
      groups[0]?.[0] ?? { line: 1, column: 1 },
      'This rule has too many selectors.',
      `Split it. At most ${limits.selectorsPerRule} are allowed.`,
    );
    return null;
  }
  const css: string[] = [];
  let root = 0;
  let pseudo = 0;
  for (const group of groups) {
    const place = group[0] ?? list[0] ?? { line: 1, column: 1 };
    if (!group.length) {
      report(place, 'A selector is missing here.', 'Remove the extra comma.');
      return null;
    }
    const compounds = splitCompounds(group, report);
    if (!compounds) return null;
    const written: string[] = [];
    let subject: string | undefined;
    let own = false;
    context.leftOut = false;
    for (const [index, compound] of compounds.entries()) {
      const result: ReturnType<typeof checkCompound> = checkCompound(compound, context, index === compounds.length - 1);
      if (!result) return null;
      if (result.root) {
        if (compounds.length > 1 && index > 0) {
          report(place, ':root can only stand first.', 'Move it to the front.');
          return null;
        }
        if (compounds.length === 1) root++;
      }
      if (result.pseudo) pseudo++;
      subject = result.part;
      own = result.own;
      const piece = result.part ? /^\[part~="([a-z.]+)"\](::.+)$/.exec(result.css) : null;
      const around = written.at(-1);
      // A knob belongs to its slider. Only the browser knows it, so it cannot be looked for inside.
      if (piece?.[2] && around?.startsWith(`[part~="${piece[1]}"]`)) written[written.length - 1] = around + piece[2];
      else written.push(result.css);
    }
    // One selector less leaves the rest of the rule. Everything about it has been checked.
    if (context.leftOut) continue;
    if (subject) subjects.push(subject);
    const only = compounds.length === 1 && !subject && !own;
    if (only) css.push(context.scope ? (written[0] === ':root' ? context.scope : `${written[0]} ${context.scope}`) : (written[0] ?? ':root'));
    else if (written[0]?.startsWith(':root'))
      css.push(`${raise}${written[0].slice(5)} ${context.scope ? `${context.scope} ` : ''}${written.slice(1).join(' ')}`);
    else css.push(`${raise} ${context.scope ? `${context.scope} ` : ''}${written.join(' ')}`);
  }
  if (root && root !== groups.length) {
    report(groups[0]?.[0] ?? { line: 1, column: 1 }, ':root cannot share a rule with parts.', 'Give :root its own rule.');
    return null;
  }
  return { css: css.join(','), root: root > 0, pseudo: pseudo === groups.length };
}

function splitCompounds(list: Token[], report: Report) {
  const compounds: Token[][] = [[]];
  let depth = 0;
  for (const token of list) {
    if (is(token, '[') || is(token, '(') || token.type === 'function') depth++;
    if (is(token, ']') || is(token, ')')) depth--;
    if (!depth && token.type === 'space') {
      compounds.push([]);
      continue;
    }
    if (!depth && token.type === 'mark' && ['>', '+', '~', '|', '*', '&'].includes(token.value)) {
      const why =
        token.value === '&'
          ? ['Rules inside rules are not supported.', 'Write the full selector on its own.']
          : token.value === '*'
            ? ['* would reach pieces of Orbis that have no public name.', 'Name the part, for example [part="button"].']
            : [`"${token.value}" is not allowed between parts, because Orbis may put something in between.`, 'Leave a space instead.'];
      report(token, why[0] ?? '', why[1] ?? '');
      return null;
    }
    compounds.at(-1)?.push(token);
  }
  return compounds;
}

function checkCompound(
  list: Token[],
  context: Context,
  last: boolean,
): { css: string; part?: string; root?: boolean; own: boolean; pseudo?: boolean } | null {
  const { report, api } = context;
  let css = '';
  let part: string | undefined;
  let own = false;
  let root = false;
  let pseudo = false;
  const attributes: { name: Token; value?: Token }[] = [];
  const later: string[] = [];
  for (let at = 0; at < list.length; at++) {
    const token = list[at];
    if (!token) break;
    if (pseudo) {
      report(token, 'Nothing can follow ::before or ::after.', 'Put states and classes in front of it.');
      return null;
    }
    if (is(token, '[')) {
      const inside: Token[] = [];
      while (++at < list.length && !is(list[at], ']')) {
        const next = list[at];
        if (next && next.type !== 'space') inside.push(next);
      }
      const [name, equals, value, rest] = inside;
      if (name?.type !== 'ident' || (equals && (!is(equals, '=') || !value || !['string', 'ident'].includes(value.type) || rest))) {
        report(token, 'This is not a public name or state.', 'Write [part="button"], or a state such as [active].');
        return null;
      }
      attributes.push({ name, value });
      if (name.value === 'part') {
        if (!value) {
          report(name, 'The part is missing its name.', 'Write [part="button"].');
          return null;
        }
        const known = currentName('part', value.value, api);
        const info = partInfo(known);
        if (!info && !away(value.value, context)) {
          const near = suggest(value.value, Object.keys(parts));
          report(
            value,
            `There is no part called "${value.value}".`,
            near ? `Did you mean "${near}"?` : 'See the list of parts in the reference.',
            'compatibility',
          );
          return null;
        }
        if (part) {
          report(value, 'One element has one part name.', 'Leave a space between the two to mean "inside".');
          return null;
        }
        part = known;
        if (info) context.usedParts.add(known);
      }
      continue;
    }
    if (is(token, '.')) {
      const name = list[++at];
      if (name?.type !== 'ident') {
        report(token, 'A class name is missing after the dot.', 'Write the class you used in a template.');
        return null;
      }
      if (!context.classes.has(name.value)) {
        const near = suggest(name.value, context.classes);
        report(
          name,
          `No template in this folder uses class="${name.value}".`,
          near ? `Did you mean ".${near}"?` : 'Parts of Orbis are selected by [part="..."], own classes only when a template uses them.',
        );
        return null;
      }
      own = true;
      later.push(`[data-own~="${name.value}"]`);
      continue;
    }
    if (is(token, ':')) {
      let next = list[++at];
      if (is(next, ':')) {
        next = list[++at];
        if (next?.type !== 'ident' || !pseudoElements.has(next.value)) {
          report(next ?? token, `::${next?.value ?? ''} is not allowed.`, 'Use ::before, ::after, ::placeholder, ::selection or ::marker.');
          return null;
        }
        if (!last) {
          report(next, `::${next.value} can only stand at the end.`, 'Remove what follows it.');
          return null;
        }
        pseudo = next.value === 'before' || next.value === 'after';
        later.push(`::${next.value}`);
        continue;
      }
      if (next?.type === 'ident' && next.value === 'root' && list.length > 0 && !css && !part) {
        root = true;
        continue;
      }
      if (next?.type === 'ident' && (next.value === 'before' || next.value === 'after')) {
        report(next, `Write ::${next.value} with two colons.`, `Replace :${next.value} by ::${next.value}.`);
        return null;
      }
      if (next?.type === 'ident' && pseudoClasses.has(next.value)) {
        later.push(`:${next.value === 'disabled' ? '' : next.value}`.replace(/:$/, states.disabled));
        continue;
      }
      if (next?.type === 'function' && (next.value === 'nth-child' || next.value === 'not')) {
        const inside: Token[] = [];
        let depth = 1;
        while (++at < list.length) {
          const inner = list[at];
          if (!inner) break;
          if (is(inner, '(') || inner.type === 'function') depth++;
          if (is(inner, ')') && --depth === 0) break;
          inside.push(inner);
        }
        if (next.value === 'nth-child') {
          if (inside.some(({ type, value }) => !['number', 'ident', 'space'].includes(type) && !['+', '-'].includes(value))) {
            report(next, 'This :nth-child() is not understood.', 'Use for example :nth-child(odd) or :nth-child(3n).');
            return null;
          }
          later.push(`:nth-child(${writeTokens(inside)})`);
          continue;
        }
        const inner = trim(inside);
        const negated = is(inner[0], '[') || is(inner[0], ':') ? checkStates(inner, part, context) : null;
        if (!negated) {
          report(next, ':not() takes one state.', 'Write for example [part="window"]:not([active]).');
          return null;
        }
        later.push(`:not(${negated})`);
        continue;
      }
      report(
        next ?? token,
        `:${next?.value ?? ''} is not supported.`,
        'Use :hover, :active, :focus-visible, :first-child, :nth-child() or :not([state]).',
      );
      return null;
    }
    if (token.type === 'ident') {
      const near = suggest(token.value, Object.keys(parts));
      report(
        token,
        `"${token.value}" is not a part.`,
        near ? `Write [part="${near}"].` : 'For an element of your own templates give it a class and write .that-class.',
      );
      return null;
    }
    report(token, `"${writeTokens([token])}" is not allowed in a selector.`, 'Use [part="..."], a state, or a class from your templates.');
    return null;
  }
  for (const { name, value } of attributes) {
    if (name.value === 'part') continue;
    if (root) {
      if (name.value === 'scheme' && value) {
        if (!context.schemes.has(value.value)) {
          const near = suggest(value.value, context.schemes);
          report(value, `theme.json has no scheme called "${value.value}".`, near ? `Did you mean "${near}"?` : 'Add it to "schemes" in theme.json.');
          return null;
        }
        later.push(`[data-theme-scheme="${value.value}"]`);
        continue;
      }
      if (name.value === 'page' && value) {
        const page = checkState(name, value, undefined, context);
        if (!page) return null;
        later.push(page);
        continue;
      }
      if (name.value !== 'dark' || value) {
        report(name, `:root has no state "${name.value}".`, 'Use :root[dark], :root[page="apps"] or :root[scheme="name"].');
        return null;
      }
      later.unshift('[data-desktop-mode="dark"]');
      continue;
    }
    const state = checkState(name, value, part, context);
    if (!state) return null;
    later.unshift(state);
  }
  if (!root && !part && !own) {
    report(list[0] ?? { line: 1, column: 1 }, 'This selector names no part.', 'Start with [part="..."].');
    return null;
  }
  if (root && (part || own || pseudo)) {
    report(list[0] ?? { line: 1, column: 1 }, ':root stands alone.', 'Leave a space before the part.');
    return null;
  }
  const info = part ? partInfo(part) : undefined;
  css = root ? ':root' : part ? (info?.selectors?.[context.variant % info.selectors.length] ?? `[part~="${part}"]`) : '';
  return { css: css + later.join(''), part, root, own, pseudo };
}

function checkStates(list: Token[], part: string | undefined, context: Context) {
  if (is(list[0], ':')) {
    const name = list[1];
    if (list.length !== 2 || name?.type !== 'ident' || !pseudoClasses.has(name.value)) return null;
    return name.value === 'disabled' ? states.disabled : `:${name.value}`;
  }
  const inside = list.filter(({ type }) => type !== 'space');
  const name = inside[1];
  if (name?.type !== 'ident') return null;
  if (inside.length === 3) return checkState(name, undefined, part, context);
  return inside.length === 5 && is(inside[2], '=') ? checkState(name, inside[3], part, context) : null;
}

function checkState(name: Token, value: Token | undefined, part: string | undefined, context: Context) {
  const { report, api } = context;
  if (name.value === 'page' && value) {
    const known = currentName('module', value.value, api);
    if (partInfo(part ?? '') && !placed.has(part ?? '')) {
      report(name, `"${part}" does not know which page it belongs to.`, `Write [part="page"][page="${value.value}"] [part="${part}"].`);
      return null;
    }
    if ((pages as readonly string[]).includes(known) || known === 'app' || Object.hasOwn(modules, known) || away(value.value, context))
      return `[data-page${!part || wholeScreen.has(part) ? '~=' : '='}"${known}"]`;
    const near = suggest(value.value, [...pages, ...Object.keys(modules)]);
    report(value, `There is no page called "${value.value}".`, near ? `Did you mean "${near}"?` : `Pages are ${pages.join(', ')}.`, 'compatibility');
    return null;
  }
  const known = currentName('state', name.value, api);
  if (!part) {
    report(name, `[${name.value}] needs a part.`, `Write [part="..."][${name.value}].`);
    return null;
  }
  const info = partInfo(part);
  const allowed: readonly string[] = info?.states ?? [];
  // What a part of a newer engine can be is not known here, only that the name means something.
  if (!value && !allowed.includes(known) && (away(name.value, context) || (!info && isPublicName(name.value, api)))) return `[data-${name.value}]`;
  if (value || !allowed.includes(known)) {
    report(
      name,
      `"${part}" has no state called "${name.value}".`,
      allowed.length
        ? `It has ${allowed.map((state) => `[${state}]`).join(', ')}, and :hover, :active and :focus-visible.`
        : 'It has :hover, :active and :focus-visible.',
      value ? 'error' : 'compatibility',
    );
    return null;
  }
  return states[known as keyof typeof states];
}

type Target = {
  subjects: readonly string[];
  rootOnly: boolean;
  pseudo: boolean;
  pointed?: boolean;
  absent?: boolean;
  allowed?: Set<string>;
  font?: boolean;
};

function checkDeclarations(list: Token[], context: Context, target: Target) {
  const { report } = context;
  const output: string[] = [];
  let group: Token[] = [];
  const groups: Token[][] = [];
  let depth = 0;
  for (const token of list) {
    if (is(token, '{')) {
      report(token, 'Rules inside rules are not supported.', 'Close the first rule with }, then write the full selector.');
      return output.join(';');
    }
    if (token.type === 'function' || is(token, '(') || is(token, '[')) depth++;
    if (is(token, ')') || is(token, ']')) depth--;
    if (depth <= 0 && is(token, ';')) {
      groups.push(group);
      group = [];
    } else group.push(token);
  }
  groups.push(group);
  for (const declaration of groups) {
    const parts = trim(declaration);
    const property = parts[0];
    if (!property) continue;
    const colon = parts[1]?.type === 'space' ? 2 : 1;
    if (property.type !== 'ident' || !is(parts[colon], ':')) {
      report(property, 'This line is not "property: value".', 'Check for a missing colon or semicolon.');
      continue;
    }
    const value = trim(parts.slice(colon + 1));
    if (!value.length) {
      report(property, `"${property.value}" has no value.`, 'Write a value after the colon.');
      continue;
    }
    const written = checkDeclaration(property, value, context, target);
    if (written) output.push(written);
  }
  return output.join(';');
}

const isAbsentToken = (name: string, { uses, api }: Context) =>
  uses.get(name) === false && !Object.hasOwn(shellValues, name) && !Object.hasOwn(themeTokens, currentName('token', name, api));

function customName(name: string, { api, prefix }: Context) {
  const short = currentName('token', name.slice(2), api);
  if (Object.hasOwn(shellValues, name.slice(2))) return `--orbis-${name.slice(2)}`;
  return Object.hasOwn(themeTokens, short) ? `--theme-${short}` : `--${prefix}${name.slice(2)}`;
}

function checkDeclaration(property: Token, value: Token[], context: Context, target: Target): string | null {
  const { report } = context;
  const custom = property.value.startsWith('--');
  const name = custom ? property.value : property.value.toLowerCase();
  if (target.rootOnly && !custom) {
    report(property, `:root only holds own variables, not "${name}".`, 'Write --name: value here, and the property on a part.');
    return null;
  }
  if (custom && Object.hasOwn(shellValues, name.slice(2))) {
    report(property, `"${name}" is set by Orbis.`, `Use it as var(${name}), and choose another name for your own.`);
    return null;
  }
  const refused = own(refusedProperties, name);
  if (refused) {
    report(property, `"${name}" is not allowed.`, refused);
    return null;
  }
  if (target.allowed && !target.allowed.has(name)) {
    report(property, `"${name}" cannot be animated.`, 'Use transform and opacity. They stay smooth on every device.');
    return null;
  }
  const important = value.findIndex((token) => is(token, '!'));
  if (important >= 0) {
    report(value[important] ?? property, '!important is not needed.', 'Remove it. A theme always wins over the default look.');
    return null;
  }
  const checked: Token[] = [];
  let leftOut: boolean = custom && isAbsentToken(name.slice(2), context);
  for (const [index, token] of value.entries()) {
    if (token.type === 'mark' && '{}<>@;'.includes(token.value)) {
      report(token, `"${token.value}" does not belong in a value.`, 'Remove it.');
      return null;
    }
    if (token.type === 'at') {
      report(token, `"@${token.value}" does not belong in a value.`, 'Remove it.');
      return null;
    }
    if (token.type === 'function') {
      if (token.value === 'url') {
        const inside = value[index + 1]?.type === 'space' ? value[index + 2] : value[index + 1];
        if (inside?.type !== 'string') {
          report(token, 'This address is not understood.', 'Write url("assets/picture.png").');
          return null;
        }
      } else if (!functions.has(token.value)) {
        report(token, `${token.value}() is not allowed.`, 'Use colours, gradients, calc() or url("assets/...").');
        return null;
      }
    }
    if (token.type === 'url' || (token.type === 'string' && previousFunction(value, index) === 'url')) {
      const path = checkAsset(token, context, target.font ? ['woff2'] : ['svg', 'png', 'jpg', 'jpeg', 'webp']);
      if (!path) return null;
      checked.push({ ...token, value: `${assetBase}${path}` });
      continue;
    }
    if (token.type === 'ident' && token.value.startsWith('--')) {
      // With a value of its own behind the comma, the browser takes that one.
      leftOut ||=
        isAbsentToken(token.value.slice(2), context) &&
        !is(
          value.slice(index + 1).find(({ type }) => type !== 'space'),
          ',',
        );
      checked.push({ ...token, value: customName(token.value, context) });
      continue;
    }
    if (token.type === 'function' && token.value === 'var' && plainOnly.has(name)) {
      report(token, `"${name}" needs a plain value.`, 'Write the value itself instead of var().');
      return null;
    }
    if (token.type === 'number' && previousFunction(value, index) === 'blur' && Number(token.value) > limits.blur) {
      report(token, `A blur of ${token.value}${token.unit} is too slow for many devices.`, `Use at most ${limits.blur}px.`);
      return null;
    }
    checked.push(token);
  }
  if (!balanced(value)) {
    report(property, 'The brackets in this value do not match.', 'Count ( and ).');
    return null;
  }
  if (!checkMeaning(name, property, value, context, target) || leftOut) return null;
  const written = name.startsWith('animation')
    ? renameKeyframes(checked, context)
    : name === 'font-family' || name === 'font' || custom
      ? renameFonts(checked, context, name !== 'font-family')
      : checked;
  return `${custom ? customName(name, context) : name}:${writeTokens(written)}`;
}

function previousFunction(value: readonly Token[], index: number) {
  for (let at = index - 1; at >= 0; at--) {
    const token = value[at];
    if (token?.type === 'space') continue;
    return token?.type === 'function' ? token.value : null;
  }
  return null;
}

function checkAsset(token: Token, { report, assets, used }: Context, types: readonly string[]) {
  const path = assetPath(token.value);
  if (!path) {
    report(
      token,
      /^(?:[a-z]+:|\/\/)/i.test(token.value) ? 'A theme cannot load anything from outside its folder.' : `"${token.value}" is not a file in assets.`,
      'Save the file in assets and write url("assets/name.png").',
    );
    return null;
  }
  if (!types.includes(path.split('.').at(-1)?.toLowerCase() ?? '')) {
    report(token, 'This kind of file cannot be used here.', `Use ${types.join(', ')}.`);
    return null;
  }
  if (assets && !assets.has(path)) {
    const near = suggest(path, assets);
    report(token, `The file "${path}" is missing.`, near ? `Did you mean "${near}"?` : 'Add it to the folder.');
    return null;
  }
  used.add(path);
  return path;
}

function checkMeaning(name: string, property: Token, value: Token[], context: Context, { subjects, pseudo, pointed, absent }: Target): boolean {
  const { report } = context;
  const words = value.filter(({ type }) => type === 'ident').map((token) => token.value.toLowerCase());
  const number = value.length === 1 && value[0]?.type === 'number' ? Number(value[0].value) : null;
  const fail = (message: string, fix: string) => {
    report(value[0] ?? property, message, fix);
    return false;
  };
  if (
    name === 'position' &&
    words.includes('fixed') &&
    !(subjects.length && subjects.every((subject) => subject === 'topbar' || subject === 'taskbar'))
  )
    return fail('position: fixed could cover the way back to the default look.', 'Place the part in a shell template, or use absolute inside it.');
  if (name === 'z-index' && !words.includes('auto') && (number === null || number < -1 || number > limits.zIndex))
    return fail('Orbis keeps the order of windows and messages.', `Use a z-index from -1 to ${limits.zIndex}.`);
  if (name === 'cursor' && words.includes('none')) return fail('The pointer cannot be hidden.', 'Use another cursor.');
  if (name === 'content') {
    if (!pseudo) return fail('content only works on ::before and ::after.', 'Add ::before or ::after to the selector.');
    if (value.some(({ type, value: text }) => type !== 'space' && type !== 'string' && !(type === 'ident' && ['none', 'normal'].includes(text))))
      return fail('content can only hold plain text.', 'Write content: "" and use background for a picture.');
    if (value.some(({ type, value: text }) => type === 'string' && /[\p{L}\p{N}]/u.test(text))) {
      if (pointed) return fail(noTooltips, 'Show the words all the time, or leave them out. Screen readers get the name from Orbis.');
      context.words = true;
    }
  }
  const essential = pseudo ? undefined : subjects.find((subject) => partInfo(subject)?.essential);
  if (essential) {
    const hidden =
      (name === 'display' && words.includes('none')) ||
      (name === 'visibility' && words.some((word) => word === 'hidden' || word === 'collapse')) ||
      (name === 'opacity' && number === 0) ||
      (name === 'pointer-events' && words.includes('none'));
    if (hidden) return fail(`"${essential}" cannot be hidden, because people need it.`, 'Change how it looks instead.');
  }
  if (name.startsWith('transition') && value.some((token) => (seconds(token) ?? 0) > limits.animationSeconds))
    return fail(`This change takes longer than ${limits.animationSeconds} seconds.`, 'Use less than a second, for example 0.2s.');
  if (name === 'animation') {
    const mayRepeat = absent || (subjects.length > 0 && subjects.every((subject) => endless.has(subject)));
    if (value.some((token) => token.type === 'function' && !['cubic-bezier', 'steps', 'linear'].includes(token.value)))
      return fail('The length of an animation has to be a plain number.', 'Write for example 0.3s.');
    for (const item of splitAt(value, ',')) {
      let depth = 0;
      let forever = false;
      let time: number | null = null;
      let count = 1;
      for (const token of item) {
        if (token.type === 'function') depth++;
        else if (is(token, ')')) depth--;
        else if (depth) continue;
        else if (token.type === 'ident') forever ||= token.value.toLowerCase() === 'infinite';
        else if (token.type === 'number') {
          time ??= seconds(token);
          if (!token.unit) count = Math.max(count, Number(token.value));
        }
      }
      if (forever && !mayRepeat) {
        if ((time ?? 0) < calmSeconds)
          return fail('This animation never stops and is quick.', `Give one round at least ${calmSeconds}s, or a number of repeats.`);
        context.endless.push({ place: value[0] ?? property, names: item.flatMap((token) => (token.type === 'ident' ? [token.value] : [])) });
      }
      if (forever && subjects.includes('power.wake') && (time ?? 0) < 2)
        return fail('This light breathes too quickly.', 'Give one round of power.wake at least 2s.');
      if (!forever && (time ?? 0) * count > limits.animationSeconds)
        return fail(`This animation runs longer than ${limits.animationSeconds} seconds.`, 'Shorten it or repeat it less often.');
      if ((forever || count > 1) && time !== null && time < 0.2)
        return fail('This would flash too quickly.', 'Use at least 0.2s for something that repeats.');
    }
  }
  return true;
}

const renameKeyframes = (value: Token[], { keyframes, prefix }: Context) =>
  value.map((token) => (token.type === 'ident' && keyframes.has(token.value) ? { ...token, value: prefix + token.value } : token));

function renameFonts(value: Token[], { fonts, prefix }: Context, quotedOnly: boolean): Token[] {
  if (!fonts.size) return value;
  if (quotedOnly)
    return value.map((token) =>
      token.type === 'string' && fonts.has(token.value.trim().toLowerCase()) ? { ...token, value: prefix + token.value.trim().toLowerCase() } : token,
    );
  return splitAt(value, ',').flatMap((item, index) => {
    const first = item[0];
    const family = familyName(item);
    const written: Token[] = first && fonts.has(family) ? [{ ...first, type: 'string', value: prefix + family }] : item;
    return index && first ? [{ ...first, type: 'mark' as const, value: ',' }, ...written] : written;
  });
}

const isProperty = (frame: readonly Token[], at: number) =>
  is(
    frame.slice(at + 1).find(({ type }) => type !== 'space'),
    ':',
  );
function checkKeyframes(condition: Token[], body: Token[], context: Context) {
  const { report } = context;
  const name = condition[0];
  if (condition.length !== 1 || name?.type !== 'ident') {
    report(name ?? { line: 1, column: 1 }, 'These @keyframes need one name.', 'Write @keyframes slide { ... }.');
    return null;
  }
  const frames: string[] = [];
  for (const { prelude, body: frame, place } of readBlocks(body, report)) {
    const steps = splitAt(prelude, ',');
    const valid = steps.every(
      ([step, extra]) =>
        step && !extra && ((step.type === 'ident' && /^(?:from|to)$/.test(step.value)) || (step.type === 'number' && step.unit === '%')),
    );
    if (!valid || !frame) {
      report(place, 'A step is written from, to or as a percentage.', 'Write for example 50% { opacity: 1 }.');
      continue;
    }
    const declarations = checkDeclarations(frame, context, { subjects: [], rootOnly: false, pseudo: false, allowed: animatable });
    if (frame.some((token, at) => token.type === 'ident' && animatable.has(token.value) && !smooth.includes(token.value) && isProperty(frame, at)))
      context.heavy.add(name.value);
    if (declarations) frames.push(`${steps.map(writeTokens).join(',')}{${declarations}}`);
  }
  return `@keyframes ${context.prefix}${name.value}{${frames.join('')}}`;
}

const fontProperties = new Set(['font-family', 'src', 'font-weight', 'font-style', 'font-display', 'font-stretch', 'unicode-range', 'size-adjust']);

function checkFontFace(body: Token[], context: Context) {
  const { report } = context;
  const place = body[0] ?? { line: 1, column: 1 };
  const kept: Token[] = [];
  let format = 0;
  for (const token of body) {
    if (format) format += token.type === 'function' || is(token, '(') ? 1 : is(token, ')') ? -1 : 0;
    else if (token.type === 'function' && token.value === 'format') format = 1;
    else kept.push(token);
  }
  const names = splitAt(kept, ';').flatMap((item) => (item[0]?.type === 'ident' ? [item[0]] : []));
  for (const name of names)
    if (!fontProperties.has(name.value)) {
      report(name, `"${name.value}" does not belong in @font-face.`, 'Use font-family, src, font-weight and font-style.');
      return null;
    }
  if (!names.some(({ value }) => value === 'font-family') || !names.some(({ value }) => value === 'src')) {
    report(place, '@font-face needs font-family and src.', 'Write src: url("assets/name.woff2").');
    return null;
  }
  const declarations = checkDeclarations(kept, context, { subjects: [], rootOnly: false, pseudo: false, font: true });
  return declarations.includes('src:') ? `@font-face{${declarations}}` : null;
}
