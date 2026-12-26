import postcss, { list, type AtRule, type ChildNode, type Container, type Declaration, type Rule } from 'postcss';

/**
 * Orbis' own sizes, limited by what a theme allows. Each stylesheet gets a second one, loaded only while a theme sets limits.
 * It repeats every rule about a limited property, also those it does not change, so that the order between them stays as it was.
 */
const none = '99999px';
const limited = (value: string, limit: string) => `min(${value},var(--limit-${limit},${none}))`;

/** With one plain text size for everything, what Orbis writes smaller grows to it. */
const written = (value: string, limit: string) =>
  list
    .space(value)
    .map((part) => (keyword.test(part) ? part : `max(${limited(part, limit)},var(--limit-least,0px))`))
    .join(' ');

const keyword =
  /^(?:0|0px|auto|none|normal|inherit|initial|unset|revert|revert-layer|fit-content|min-content|max-content|stretch|-.*|[\d.]+(?:%|fr|vh|dvh|svh|vw|vmin|vmax|cqi|cqw|ch|s|ms)?)$/;
// These make room for a bar, a notch or an icon. They are no empty space.
const measured = /var\(--[\w-]*(?:height|inset|safe|bar|dock|top|bottom|width|left|right|offset|drawer)/;
const sizes = (value: string, limit: string) =>
  list
    .space(value)
    .map((part) => (part === '/' || keyword.test(part) || measured.test(part) ? part : limited(part, limit)))
    .join(' ');

const px = (value: string) => {
  const [, number, unit] = /^([\d.]+)(px|rem)$/.exec(value) ?? [];
  return number ? Number(number) * (unit === 'rem' ? 16 : 1) : undefined;
};
const isControl = (prop: string, value: string) => {
  const size = px(value);
  // What only has to be so high at least still grows with its content.
  return size !== undefined && size >= 28 && size <= (prop.startsWith('min-') ? 120 : 64);
};
const weight = (value: string) => (/^\d+$/.test(value) ? `var(--limit-${Number(value) >= 550 ? 'bold' : 'plain'},${value})` : value);
const heading = /(?:^|[\s>+~])h[1-4]\b[^\s>+~]*$|(?:title|heading|headline)[^\s>+~]*$/;
const corners = /^border(?:-[a-z]+)*-radius$/;
const spaces = /^(?:padding|margin)(?:-[a-z]+)*$|^(?:row-|column-)?gap$/;
const heights = ['height', 'min-height', 'block-size', 'min-block-size'];
const widths = ['width', 'min-width', 'inline-size', 'min-inline-size'];
const pictures = /logo|avatar|picture|image|photo|screenshot|preview|wallpaper|chart|graph|spark|skeleton|canvas|map|code|editor|textarea|scroll/i;
const searches = /search|find|input|field|select/i;
/** What covers the whole screen before and after a session keeps its size. */
const scenes = /startup|splash|orbit|recovery|welcome|onboarding|auth-|login|logging|session-|guest/i;

const blurred = (value: string) =>
  list.comma(value).some((shadow) => {
    if (/^var\(/.test(shadow)) return !/ring|focus|edge|line/.test(shadow);
    if (/\binset\b/.test(shadow)) return false;
    const [, , blur = ''] = list.space(shadow).filter((part) => /^-?[\d.]+(?:px|rem|em)?$/.test(part));
    return Number.parseFloat(blur) > 1;
  });

const time = /^(?:[\d.]+m?s|calc\(.*\)|var\(--[\w-]*(?:duration|time|delay|speed)[\s\S]*\))$/;
/** What Orbis moves once is over at once where a theme moves things itself. What turns for as long as work goes on stays. */
const over = (value: string) => `var(--limit-time,${value})`;
function movement(prop: string, value: string): Change[] | null {
  const own = prop.startsWith('animation') ? 'animation' : 'transition';
  const parts = list.comma(value).map((part) => list.space(part));
  if (prop !== own) return [{ prop, value: parts.map((words) => words.map((word) => (time.test(word) ? over(word) : word)).join(' ')).join(',') }];
  const times = parts.map((words) => words.filter((word) => time.test(word)));
  if (!times.some((found) => found.length)) return null;
  const limits = (at: number) =>
    parts.map((words, entry) => (words.includes('infinite') ? (times[entry]?.[at] ?? '0s') : over(times[entry]?.[at] ?? '0s'))).join(',');
  return [
    { prop: `${own}-duration`, value: limits(0) },
    { prop: `${own}-delay`, value: limits(1) },
  ];
}

type Change = { prop: string; value: string };
function change({ prop, value }: Declaration, rule: Rule): Change | Change[] | null {
  const selector = rule.selector;
  if (corners.test(prop)) return { prop, value: sizes(value, 'corner') };
  if (spaces.test(prop)) {
    const roomForIcon = searches.test(selector) && /^padding/.test(prop) && /-(?:left|right|inline(?:-start|-end)?)$/.test(prop);
    return { prop, value: roomForIcon ? value : sizes(value, 'gap') };
  }
  if (heights.includes(prop)) return { prop, value: isControl(prop, value) && !pictures.test(selector) ? limited(value, 'control') : value };
  if (widths.includes(prop)) {
    const square = rule.nodes.some((node) => node.type === 'decl' && heights.includes(node.prop) && node.value === value);
    return { prop, value: square && isControl(prop, value) && !pictures.test(selector) ? limited(value, 'control') : value };
  }
  if (/^(?:animation|transition)(?:-duration|-delay)?$/.test(prop)) return movement(prop, value);
  const kind = heading.test(selector) ? 'heading' : 'text';
  if (prop === 'font-size') return { prop, value: written(value, kind) };
  if (prop === 'font') {
    if (keyword.test(value)) return { prop: 'font-size', value };
    const size = list.space(value).find((part) => /^(?:[\d.]+(?:px|rem|em|%)|(?:calc|min|max|clamp)\(.*\))(?:\/|$)/.test(part));
    const heavy = list.space(value).find((part) => /^[1-9]\d\d$/.test(part));
    return [
      ...(heavy ? [{ prop: 'font-weight', value: weight(heavy) }] : []),
      ...(size ? [{ prop: 'font-size', value: written(size.replace(/\/[^()]*$/, ''), kind) }] : []),
    ];
  }
  if (prop === 'letter-spacing') return { prop, value: `var(--limit-letters,${value})` };
  if (prop === 'font-weight') return { prop, value: weight(value) };
  if (prop === 'box-shadow' || prop === 'text-shadow') return { prop, value: blurred(value) ? `var(--limit-shadow,${value})` : value };
  return null;
}

/** One id above Orbis and below a theme. */
const raise = (selector: string) => selector.replace(/^(?:[a-z][\w-]*|\*)?/i, (tag) => `${tag}:not(#o)`);

function limit(container: Container): ChildNode[] {
  return (container.nodes ?? []).flatMap((node): ChildNode[] => {
    if (node.type === 'atrule') {
      const rule = node as AtRule;
      if (!['media', 'container', 'supports', 'layer'].includes(rule.name) || !rule.nodes) return [];
      const inside = limit(rule);
      return inside.length ? [rule.clone({ nodes: inside })] : [];
    }
    if (node.type !== 'rule') return [];
    const rule = node as Rule;
    const selectors = rule.selectors.filter((selector) => !scenes.test(selector));
    if (!selectors.length) return [];
    const declarations = rule.nodes.flatMap((inner) => {
      if (inner.type !== 'decl') return [];
      return [change(inner, rule) ?? []].flat().map((changed) => postcss.decl({ ...changed, important: inner.important }));
    });
    return declarations.length ? [postcss.rule({ selectors: selectors.map(raise), nodes: declarations })] : [];
  });
}

export function limitSheet(css: string): string {
  const sheet = postcss.root({ nodes: limit(postcss.parse(css)) });
  sheet.walk((node) => {
    node.raws = {
      before: '',
      between: node.type === 'decl' ? ':' : '',
      after: '',
      semicolon: false,
      ...(node.type === 'atrule' && { afterName: ' ' }),
    };
  });
  return sheet.toString();
}
