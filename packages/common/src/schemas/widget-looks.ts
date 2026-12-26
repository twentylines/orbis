import { createFormat, resolveTemplate, type TemplateScope, type ViewNode, viewText } from './template-view.js';
import { hexLuminance } from './theme/manifest.js';
import type { Message } from './theme/messages.js';
import type { WidgetSize } from './theme/registry.js';
import { sampleScope } from './widget-preview.js';
import type { WidgetContent } from './widgets.js';

/** What of a theme counts for a widget. Orbis itself is one of them. */
export type WidgetLook = {
  id: string;
  name: string;
  /** The size of its text in pixels. */
  text: number;
  surface: { light: string; dark: string };
};
export const orbisLook: WidgetLook = { id: 'orbis', name: 'Orbis', text: 16, surface: { light: '#f8faf6', dark: '#101715' } };

/** The measures of widget-view.css and blocks.css for a tile of 230 pixels. */
const pad = 22;
const space = 12;
const short = 230;
const long = 478;
type Tile = Exclude<WidgetSize, 'bar'>;
const tiles: Record<Tile, { width: number; height: number }> = {
  small: { width: short, height: short },
  medium: { width: long, height: short },
  large: { width: long, height: long },
};

type Part = Extract<ViewNode, { type: 'part' }>;
type Box = { width: number; height: number };
type Around = {
  tile: Tile;
  text: number;
  within: 'body' | 'column' | 'group' | 'entry' | 'else';
  after?: ViewNode;
  before?: ViewNode;
  tight?: boolean;
  broken: Set<string>;
};
const isPart = (node: ViewNode | undefined, name: string): node is Part => node?.type === 'part' && node.name === name;
const isInline = (node: ViewNode) => node.type === 'text' || (node.type === 'element' && ['span', 'strong', 'small'].includes(node.tag));
const words = (nodes: readonly ViewNode[]): string =>
  nodes
    .map((node) => (node.type === 'text' ? node.text : 'children' in node ? words(node.children) : ''))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
/** Letters are about half as wide as their size. Never less, or a full tile would count as one with room. */
const written = (text: string, size: number, line: number, width: number, wraps = true): Box => {
  const long = text.length * size * 0.51;
  return { width: Math.min(long, width), height: text ? line * (wraps ? Math.max(1, Math.ceil(long / width)) : 1) : 0 };
};

function blockSize(node: Part, width: number, around: Around): Box | null {
  const { block = {}, children, name } = node;
  const small = Math.max(13, around.text * 0.75);
  const line = small * 1.385;
  const text = (more = words(children)) => written(more, small, line, width);
  switch (name) {
    case 'value': {
      const beside = isPart(around.before, 'gauge');
      const length = Math.max(1, (block.number ?? words(children)).length + (block.unit?.length ?? 0) * 0.5);
      const font = Math.min(Math.max(around.text * 1.75, beside ? 36 : 44), ((beside ? 78 : 186) * 2.05) / length);
      const detail = written([block.label, block.detail].filter(Boolean).join(', '), small, line, width);
      return { width: Math.max(length * font * 0.55, detail.width), height: font + detail.height };
    }
    case 'gauge': {
      if (block.kind === 'fill') return null;
      if (block.kind === 'bar') return { width, height: 8 };
      if (block.kind === 'arc') return { width, height: ((width + 8) * 104) / 186 };
      const side = around.tight ? 84 : children.some((child) => isPart(child, 'gauge')) ? 104 : 92;
      return { width: side, height: side };
    }
    case 'chart': {
      const bars = block.kind === 'bars';
      const labels = block.labels?.length ? 22 : 0;
      if (!bars) return { width, height: 104 + labels - (around.after || labels ? 0 : pad) };
      if (around.tile === 'large') return { width, height: 68 + labels };
      if (isPart(around.after, 'widget.foot')) return { width, height: 36 + labels };
      const crowded = around.tile === 'small' && isPart(around.before, 'value') && around.before.block?.detail;
      return { width, height: (crowded ? 56 : 68) + labels };
    }
    case 'icon': {
      const side = around.within === 'body' ? 56 : around.within === 'entry' ? 40 : 32;
      return { width: side, height: side };
    }
    case 'icons': {
      const count = children.length + (block.more ? 1 : 0);
      if (!count) return { width: 0, height: 0 };
      if (block.kind === 'stack') return { width: 48 + (count - 1) * 34, height: 48 };
      const [side, across] = block.kind === 'grid' ? [52, 5] : [32, Math.max(1, Math.floor((width + 14) / 46))];
      const rows = Math.ceil(count / across);
      return { width: Math.min(count, across) * (side + 14) - 14, height: rows * side + (rows - 1) * 14 };
    }
    case 'clock':
      return block.kind === 'digits' ? { width: 130, height: 48 + line } : { width: 186, height: 186 };
    case 'status':
      return { width: text().width + 28, height: small * 2 };
    case 'button':
      return { width: 40, height: 40 };
    case 'progress':
      return { width, height: 6 };
    case 'name':
      return written(words(children), Math.max(17, around.text * 0.94), 22, width, around.within !== 'entry');
    case 'line':
    case 'fact': {
      const said = name === 'fact' ? `${block.label ?? ''}  ${words(children)}` : words(children);
      const box = written(said, small, line, width, name === 'fact' || around.within !== 'entry');
      if (box.height > line && /\d/.test(said)) around.broken.add(said);
      return name === 'fact' ? { width, height: box.height } : box;
    }
    case 'widget.foot':
      return stack(children, width, { ...around, within: 'else' }, 2);
    case 'group':
      return row(node, width, around);
    case 'columns':
      return columns(children, width, around);
    default:
      return stack(children, width, { ...around, within: 'else' }, 0);
  }
}

function row({ children, block }: Part, width: number, around: Around): Box {
  const within = around.within === 'entry' ? 'entry' : 'group';
  const boxes = children.flatMap((child, at) => {
    if (child.type === 'text' && !child.text.trim()) return [];
    const box = sizeOf(child, width, { ...around, within, before: children[at - 1], after: children[at + 1] });
    return box ? [box] : [];
  });
  if (block?.kind === 'apart' || within === 'entry') return { width, height: Math.max(0, ...boxes.map(({ height }) => height)) };
  const lines: Box[] = [];
  for (const box of boxes) {
    const last = lines.at(-1);
    if (last && last.width + space + box.width <= width) {
      last.width += space + box.width;
      last.height = Math.max(last.height, box.height);
    } else lines.push({ ...box });
  }
  return { width, height: lines.reduce((sum, { height }) => sum + height, 0) + space * Math.max(0, lines.length - 1) };
}

/** Columns reach the edges of the tile, so its padding is theirs. */
function columns(children: readonly ViewNode[], width: number, around: Around): Box {
  const all = children.filter((child) => isPart(child, 'column'));
  const across = Math.max(1, Math.min(all.length, Math.floor((width + pad * 2) / 152)));
  const inside = (width + pad * 2) / across - pad * 2;
  const heights = all.map((child) => ('children' in child ? stack(child.children, inside, { ...around, within: 'column' }, space).height : 0));
  let height = 0;
  for (let at = 0; at < heights.length; at += across) height += Math.max(...heights.slice(at, at + across)) + pad * 2;
  return { width, height: height - pad * (around.after ? 1 : 2) };
}

function sizeOf(node: ViewNode, width: number, around: Around): Box | null {
  const small = Math.max(13, around.text * 0.75);
  if (isInline(node)) return written(words([node]), small, small * 1.385, width);
  if (node.type === 'part') return blockSize(node, width, around);
  if (node.type !== 'element') return { width: 0, height: 0 };
  if (node.tag === 'ul') {
    const gap = around.tile === 'large' && node.children.length < 5 ? 22 : 8;
    return stack(node.children, width, { ...around, within: 'else' }, gap);
  }
  if (node.tag === 'li') return stack(node.children, width, { ...around, within: 'entry' }, 6);
  if (node.tag === 'img') return { width: 0, height: 0 };
  return stack(node.children, width, around, 0);
}

function stack(nodes: readonly ViewNode[], width: number, around: Around, gap: number): Box {
  const groups: ViewNode[][] = [];
  for (const node of nodes) {
    const last = groups.at(-1);
    if (isInline(node) && last?.[0] && isInline(last[0])) last.push(node);
    else groups.push([node]);
  }
  const seen = groups.filter(([first, ...rest]) => first && (rest.length || first.type !== 'text' || first.text.trim()));
  const tight = seen.filter(([node]) => isPart(node, 'group')).length > 1;
  const boxes = seen.flatMap(([first, ...rest], at) => {
    if (!first) return [];
    const near = { before: seen[at - 1]?.[0], after: seen[at + 1]?.[0], tight: tight || around.tight };
    const small = Math.max(13, around.text * 0.75);
    const box = rest.length
      ? written(words([first, ...rest]), small, small * 1.385, width)
      : sizeOf(first, width, { ...around, before: near.before, after: near.after, ...(near.tight && { tight: true }) });
    return box ? [box] : [];
  });
  return {
    width: Math.max(0, ...boxes.map((box) => box.width)),
    height: boxes.reduce((sum, { height }) => sum + height, 0) + gap * Math.max(0, boxes.length - 1),
  };
}

/** How many pixels a tile is too tall for its place, with Orbis' own measures. 0 fits. */
export function tooTall(nodes: readonly ViewNode[], tile: Tile, text = 16, broken = new Set<string>()): number {
  const { width, height } = tiles[tile];
  const inside = width - pad * 2;
  const head = nodes.find((node) => isPart(node, 'widget.header'));
  const around: Around = { tile, text, within: 'body', broken };
  const body = stack(
    nodes.filter((node) => node !== head),
    inside,
    around,
    space,
  ).height;
  const title = head && 'children' in head ? words(head.children).length * 7.7 + (isPart(head, 'widget.header') && head.block?.icon ? 28 : 0) : 0;
  const detail = isPart(head, 'widget.header') ? (head.block?.detail?.length ?? 0) * 6.7 : 0;
  const lines = head ? Math.max(1, Math.ceil((title + detail + 8) / inside)) : 0;
  return Math.max(0, Math.round((head ? lines * 20 + space : 0) + body - (height - pad * 2)));
}

const listed = (names: readonly string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? ''));

/** Without a disk or an AI tool Orbis says so itself, in place of the widget. */
const neverEmpty = ['disks', 'ai-tools'];
/** The same with nothing to show: every list is empty and nothing of its own source is known. */
function emptyScope(scope: TemplateScope): TemplateScope {
  return {
    ...scope,
    lists: Object.fromEntries(Object.entries(scope.lists).map(([name, rows]) => [name, neverEmpty.includes(name) ? rows : []])),
    values: Object.fromEntries(
      Object.entries(scope.values).flatMap(([name, value]) =>
        Object.hasOwn(scope.lists, name) && !neverEmpty.includes(name) ? [[name, 0]] : name.startsWith('own.') ? [] : [[name, value]],
      ),
    ),
  };
}

/** Colours written into widget.css stand on the surface of every theme, unless their rule brings its own ground. */
function hardToRead(css: string, look: WidgetLook): { colour: string; mode: string }[] {
  return [...css.matchAll(/\{([^{}]*)\}/g)].flatMap(([, rule = '']) => {
    const colour = /(?:^|;)\s*color\s*:\s*(#[\da-f]{3,8})/i.exec(rule)?.[1];
    const letters = hexLuminance(colour);
    if (!colour || letters === null || /(?:^|;)\s*background(?:-color)?\s*:/i.test(rule)) return [];
    return (['light', 'dark'] as const).flatMap((mode) => {
      const ground = hexLuminance(look.surface[mode]);
      return ground !== null && (Math.max(letters, ground) + 0.05) / (Math.min(letters, ground) + 0.05) < 3 ? [{ colour, mode }] : [];
    });
  });
}

export type WidgetOutline = {
  /** The names of the themes that show it like this. */
  themes: string[];
  sizes: Partial<Record<WidgetSize, string>>;
  /** With empty lists and without an answer, where that is something else. */
  empty?: Partial<Record<WidgetSize, string>>;
};
export type WidgetLooks = { messages: Message[]; outlines: WidgetOutline[] };

/** What a widget says in every theme with made-up values, and what does not fit there. The layout is worked out, not drawn. */
export function widgetLooks(content: WidgetContent, looks: readonly WidgetLook[], now: number): WidgetLooks {
  const format = createFormat({ hour12: false, locale: 'en' });
  const { manifest } = content;
  const outlines = new Map<string, WidgetOutline>();
  const problems = new Map<string, { message: Omit<Message, 'message'>; themes: string[]; said: string }>();
  for (const look of looks) {
    const note = (file: string, said: string, fix: string) => {
      const key = `${said}\n${fix}`;
      const known = problems.get(key) ?? { said, themes: [], message: { file, line: 1, column: 1, level: 'error' as const, fix } };
      problems.set(key, { ...known, themes: [...known.themes, look.name] });
    };
    const sizes: WidgetOutline['sizes'] = {};
    const empty: NonNullable<WidgetOutline['empty']> = {};
    for (const size of manifest.sizes) {
      const scope = sampleScope(manifest, size, now, look.id);
      const nodes = resolveTemplate(content.nodes, scope, format);
      const text = viewText(nodes);
      sizes[size] = text;
      const bare = resolveTemplate(content.nodes, emptyScope(scope), format);
      const nothing = viewText(bare);
      if (nothing !== text) empty[size] = nothing;
      if (size === 'bar') {
        const letters = text.replace(/\[[^\]]*\]/g, '').length;
        if (letters > 48) note('template.html', `The size bar has ${letters} letters, which is too long for a bar.`, 'Keep it to about 30.');
        continue;
      }
      const broken = new Set<string>();
      const over = tooTall(nodes, size, look.text, broken);
      for (const said of broken)
        note(
          'template.html',
          `The size ${size} breaks "${said}" into two lines.`,
          'Say one thing in a line, shorten it, or put each value into <part name="fact" label="...">.',
        );
      if (over > 4)
        note(
          'template.html',
          `The size ${size} is about ${over} pixels too tall for its tile.`,
          size === 'large'
            ? 'Show fewer entries with limit="...", or leave out a block.'
            : `Leave out a block or a line, show fewer entries with limit="...", or move it to a larger size.`,
        );
      const rest = bare.filter((node) => !isPart(node, 'widget.header'));
      if (!viewText(rest))
        note(
          'template.html',
          `The size ${size} is empty when there is nothing to show.`,
          'Say so in words, for example <if data="updates" above="0" not><part name="name">Everything is up to date</part></if>.',
        );
    }
    for (const { colour, mode } of hardToRead(content.css, look))
      note(
        'widget.css',
        `${colour} is hard to read in ${mode} mode.`,
        'Use a colour of the theme, such as var(--ink), var(--muted) or var(--accent).',
      );
    const key = JSON.stringify([sizes, empty]);
    const same = outlines.get(key);
    if (same) same.themes.push(look.name);
    else outlines.set(key, { themes: [look.name], sizes, ...(Object.keys(empty).length && { empty }) });
  }
  return {
    messages: [...problems.values()].map(({ message, themes, said }) => ({
      ...message,
      message: `In ${themes.length === looks.length && looks.length > 1 ? 'every theme' : listed(themes)}: ${said}`,
    })),
    outlines: [...outlines.values()],
  };
}
