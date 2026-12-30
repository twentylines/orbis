export type Box = { left: number; top: number; width: number; height: number };

const widestCorner = 12;
/** A round control gets the corners of a question while it grows, or it would end as an egg. */
export function cornerWhile(own: string, start: Box, at: number) {
  const half = Math.min(start.width, start.height) / 2;
  const said = Number.parseFloat(own) || 0;
  const from = Math.min(half, own.trim().split(' ')[0]?.endsWith('%') ? (said / 100) * Math.min(start.width, start.height) : said);
  const to = Math.min(from, widestCorner);
  return from + (to - from) * Math.min(1, Math.max(0, at));
}

export type Room = { left: number; top: number; right: number; bottom: number };
export type Way = { apply: (at: number) => void; release: () => void };

const smallest = 72;
const narrowestQuestion = 264;
const widestEntry = 420;

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, Math.max(low, high)));

/** Changes styles that belong to the page, and gives them back as they were. */
function borrow(node: HTMLElement, names: string[]) {
  const old = names.map((name) => [name, node.style.getPropertyValue(name), node.style.getPropertyPriority(name)] as const);
  return () => {
    for (const [name, value, priority] of old) {
      if (value) node.style.setProperty(name, value, priority);
      else node.style.removeProperty(name);
    }
  };
}

const isButton = (node: Element) => node.matches('button, a, .btn');

/** The widths a row of buttons gets when one of them needs more room. Nothing when the row has too little. */
export function shareRow(own: number, others: number[], free: number, gap: number, need: number) {
  const total = own + others.reduce((sum, width) => sum + width, 0);
  const least = others.map((width) => Math.min(width, smallest));
  const wish = others.length === 1 ? Math.max(need, total * 0.62) : need;
  const most = total + free - least.reduce((sum, width) => sum + width, 0);
  if (need <= most) {
    const width = Math.max(own, Math.min(wish, most));
    const missing = Math.max(0, width - own - free);
    const spare = others.reduce((sum, other, index) => sum + other - (least[index] ?? 0), 0);
    return { width, others: others.map((other, index) => other - (spare ? ((other - (least[index] ?? 0)) / spare) * missing : 0)), alone: false };
  }
  const alone = total + free + gap * others.length;
  return need <= alone
    ? { width: Math.max(need, Math.min(alone, total + gap * others.length)), others: others.map(() => 0), alone: true }
    : undefined;
}

/** The buttons beside it get narrower while it grows. */
export function giveWay(control: HTMLElement, need: number): Way | undefined {
  const parent = control.parentElement;
  if (!parent) return;
  const style = getComputedStyle(parent);
  if (!style.display.includes('flex') || style.flexDirection.startsWith('column')) return;
  const own = control.getBoundingClientRect();
  const others = [...parent.children].filter((node): node is HTMLElement => {
    const box = node.getBoundingClientRect();
    return node !== control && node instanceof HTMLElement && box.width > 0 && box.bottom > own.top && box.top < own.bottom;
  });
  if (!others.every((node) => isButton(node) || (node.childElementCount > 0 && [...node.children].every(isButton)))) return;
  const gap = Number.parseFloat(style.columnGap) || 0;
  const widths = others.map((node) => node.getBoundingClientRect().width);
  const inner = parent.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
  const free = Math.max(0, inner - own.width - widths.reduce((sum, width) => sum + width, 0) - gap * others.length);
  const plan = shareRow(own.width, widths, free, gap, need);
  if (!plan) return;
  const names = [
    'flex',
    'width',
    'min-width',
    'max-width',
    'white-space',
    'overflow',
    'transition',
    'opacity',
    'margin-inline-end',
    'padding-inline',
  ];
  const nodes = [control, ...others];
  const backs = nodes.map((node) => borrow(node, names));
  const from = [own.width, ...widths];
  const to = [plan.width, ...plan.others];
  const paddings = nodes.map((node) => Number.parseFloat(getComputedStyle(node).paddingInlineStart) || 0);
  for (const node of nodes) {
    Object.assign(node.style, { flex: 'none', minWidth: '0', maxWidth: 'none', whiteSpace: 'nowrap', transition: 'none' });
    if (node !== control) node.style.overflow = 'hidden';
  }
  const most = own.width + widths.reduce((sum, width) => sum + width, 0) + free + (plan.alone ? gap * others.length : 0);
  return {
    apply(at) {
      nodes.forEach((node, index) => {
        const start = from[index] ?? 0;
        const width = start + ((to[index] ?? 0) - start) * at;
        node.style.width = `${clamp(width, 0, node === control ? most : Number.POSITIVE_INFINITY)}px`;
        if (!plan.alone || node === control) return;
        node.style.opacity = String(clamp(1 - at * 2, 0, 1));
        node.style.paddingInline = `${(paddings[index] ?? 0) * clamp(1 - at, 0, 1)}px`;
        node.style.marginInlineEnd = `${-(gap + 2) * at}px`;
      });
    },
    release: () => {
      for (const back of backs) back();
    },
  };
}

/** On the edge of the control that is nearer to the edge of the room. */
function alongEdge(at: Box, width: number, room: Room) {
  const isRight = at.left + at.width / 2 > (room.left + room.right) / 2;
  return clamp(isRight ? at.left + at.width - width : at.left, room.left, room.right - width);
}

/** One line where the control is, over what stands beside it. */
export function lineBesides(at: Box, width: number, height: number, room: Room): Box | undefined {
  if (width > room.right - room.left) return;
  const wide = Math.max(width, at.width);
  return { left: alongEdge(at, wide, room), top: at.top - (height - at.height) / 2, width: wide, height };
}

/** More than one line grows down from the upper edge of the control, or up from its lower one. */
export function placeBesides(at: Box, size: { width: number; height: number }, room: Room): Box {
  const height = Math.min(size.height, room.bottom - room.top);
  const bottom = at.top + at.height;
  const goesDown = at.top + height <= room.bottom || room.bottom - at.top >= bottom - room.top;
  return {
    left: alongEdge(at, size.width, room),
    top: clamp(goesDown ? at.top : bottom - height, room.top, room.bottom - height),
    width: size.width,
    height,
  };
}

/** An entry keeps its place in the menu. A question that is taller than the menu takes the place of all of it. */
export function placeInMenu(menu: HTMLElement, item: HTMLElement, room: Room, line: number | undefined, heightAt: (width: number) => number) {
  const box = menu.getBoundingClientRect();
  const entry = item.getBoundingClientRect();
  const edge = Math.max(0, entry.left - box.left);
  const widest = Math.min(widestEntry, room.right - room.left);
  const isLine = line !== undefined && line + edge * 2 <= widest;
  const wide = Math.max(box.width, isLine ? line + edge * 2 : Math.min(narrowestQuestion + edge * 2, widest));
  const growsLeft = menu.dataset.align === 'end' || box.left + wide > room.right;
  const extra = wide - box.width;
  const entries = [...menu.querySelectorAll('[role^="menuitem"], [role="separator"]')].filter((node) => node !== item);
  let way: Way | undefined;
  const widen = () => {
    if (extra <= 0) return;
    const side = growsLeft ? 'marginLeft' : 'marginRight';
    const back = borrow(menu, ['width', 'min-width', 'max-width', 'margin-left', 'margin-right', 'transition']);
    Object.assign(menu.style, { minWidth: '0', maxWidth: 'none', transition: 'none' });
    way = {
      apply(at) {
        const wider = extra * Math.max(0, at);
        menu.style.width = `${box.width + wider}px`;
        menu.style[side] = `${-wider}px`;
      },
      release: back,
    };
  };
  if (isLine) {
    widen();
    return { shape: 'line' as const, way, end: undefined, covers: [], isWhole: false };
  }
  const left = clamp(growsLeft ? box.right - wide : box.left, room.left, room.right - wide);
  const width = wide - edge * 2;
  const height = heightAt(width);
  const lower = entry.bottom - height;
  const top = lower >= box.top + edge ? lower : clamp(entry.top, box.top + edge, box.bottom - edge - height);
  const covers = entries.filter((node) => {
    const other = node.getBoundingClientRect();
    return other.bottom > top && other.top < top + height;
  });
  if (height + edge * 2 <= box.height && covers.length < entries.length) {
    widen();
    return { shape: 'tall' as const, way, end: { left: left + edge, top, width, height }, covers, isWhole: false };
  }
  const whole = Math.min(heightAt(wide), room.bottom - room.top);
  const start = clamp(menu.dataset.side === 'top' ? box.bottom - whole : box.top, room.top, room.bottom - whole);
  return { shape: 'tall' as const, way, end: { left, top: start, width: wide, height: whole }, covers: [], isWhole: true };
}
