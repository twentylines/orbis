import { prefersReducedMotion } from './motion-setting';
import { frameSeconds, Spring } from './spring';

type Cell = { width: Spring; seen: Spring; at: 'left' | 'right'; natural: number };
type Region = (left: number, right: number, aim: { left: number; right: number }) => void;

/** Half of what the time in the middle needs. */
const clockRoom = 92;

const spring = () => new Spring(0, 300, 23);

/**
 * The parts of the top bar share its width. Styles say how wide each of them is in the end; this moves them there,
 * so that a part that opens takes its room from the others.
 */
export function createBarMotion(bar: HTMLElement, region: Region) {
  const cells = new Map<HTMLElement, Cell>();
  let frame = 0;
  let last = 0;
  let room = { width: 0, start: 0, end: 0 };
  /** Somebody else moves this one, frame by frame. */
  let lent: { node: HTMLElement; aim: number } | undefined;

  const sum = (at: Cell['at'], key: 'value' | 'target', only: (node: HTMLElement) => boolean = () => true) => {
    let total = 0;
    for (const [node, cell] of cells)
      if (cell.at === at && only(node)) total += lent?.node === node && key === 'target' ? lent.aim : Math.max(0, cell.width[key]);
    return total;
  };
  const follows = (node: HTMLElement) => (other: HTMLElement) => Boolean(node.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING);
  const tell = () =>
    region(room.start + sum('left', 'value'), room.end - sum('right', 'value'), {
      left: room.start + sum('left', 'target'),
      right: room.end - sum('right', 'target'),
    });
  const draw = () => {
    for (const [node, { width, seen }] of cells) {
      node.style.width = `${Math.max(0, width.value).toFixed(2)}px`;
      node.style.opacity = seen.value > 0.995 ? '' : Math.max(0, seen.value).toFixed(3);
    }
    tell();
  };
  const settle = () => {
    bar.removeAttribute('data-moving');
    for (const node of cells.keys()) {
      node.style.removeProperty('width');
      node.style.removeProperty('opacity');
    }
  };
  const tick = (now: number) => {
    const seconds = frameSeconds(now, last);
    last = now;
    const still = prefersReducedMotion();
    let busy = false;
    for (const [node, { width, seen }] of cells) {
      if (lent?.node !== node) busy = width.step(seconds, still) || busy;
      busy = seen.step(seconds, still) || busy;
    }
    draw();
    frame = busy ? requestAnimationFrame(tick) : 0;
    if (!busy && !lent) settle();
  };
  const wake = () => {
    bar.setAttribute('data-moving', '');
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  };

  const sync = (now = false) => {
    if (bar.querySelector('[data-toolbar-editing]')) {
      stop();
      settle();
      cells.clear();
      return;
    }
    const first = cells.size === 0;
    const nodes = [...bar.querySelectorAll<HTMLElement>('[data-bar-cell]')];
    for (const node of cells.keys()) if (!nodes.includes(node)) cells.delete(node);
    settle();
    // Something is open, and it needs the room more.
    bar.style.setProperty('--bar-free', '0px');
    const { paddingLeft, paddingRight, borderLeftWidth } = getComputedStyle(bar);
    const inset = Number.parseFloat(borderLeftWidth) || 0;
    room = {
      width: bar.clientWidth,
      start: (Number.parseFloat(paddingLeft) || 0) + inset,
      end: bar.offsetWidth - (Number.parseFloat(paddingRight) || 0) - inset,
    };
    const grows = nodes.find((node) => node.querySelector('[data-news]'));
    if (grows && !bar.hasAttribute('data-open')) {
      let start = room.start;
      let end = room.end;
      for (const node of nodes) {
        if (node === grows || node.hasAttribute('data-gone')) continue;
        if (node.dataset.barCell === 'left') start += node.getBoundingClientRect().width;
        else end -= node.getBoundingClientRect().width;
      }
      // The time steps aside, but only as far as the words need.
      bar.style.setProperty('--bar-free', `${Math.max(0, Math.floor(end - start - clockRoom * 2))}px`);
    }
    let moves = false;
    for (const node of nodes) {
      const gone = node.hasAttribute('data-gone');
      const natural = gone ? 0 : node.getBoundingClientRect().width;
      let cell = cells.get(node);
      if (!cell) {
        cell = { width: spring(), seen: new Spring(0, 420, 40), at: node.dataset.barCell === 'left' ? 'left' : 'right', natural };
        cells.set(node, cell);
        if (first) {
          cell.width.snap(natural);
          cell.seen.snap(gone ? 0 : 1);
        }
      }
      cell.natural = natural;
      if (lent?.node !== node) cell.width.target = natural;
      cell.seen.target = gone ? 0 : 1;
      if (now && lent?.node !== node) {
        cell.width.snap();
        cell.seen.snap();
      }
      moves ||= Math.abs(cell.width.value - cell.width.target) > 0.25 || cell.seen.value !== cell.seen.target;
    }
    if (moves || lent) {
      bar.setAttribute('data-moving', '');
      draw();
      wake();
    } else {
      stop();
      tell();
    }
  };
  const stop = () => {
    cancelAnimationFrame(frame);
    frame = 0;
  };

  const entered = ({ animationName }: AnimationEvent) => {
    if (animationName === 'orbis-chrome-enter') bar.setAttribute('data-entered', '');
  };
  bar.addEventListener('animationend', entered);

  return {
    sync,
    /** The search field moves its own part, and the others make way in the same frame. */
    lend(node: HTMLElement, width: number, aim: number) {
      const cell = cells.get(node);
      if (!cell) return 0;
      if (!lent) bar.setAttribute('data-moving', '');
      lent = { node, aim };
      cell.width.snap(width);
      if (!frame) draw();
      return bar.offsetWidth - room.end + sum('right', 'value', follows(node));
    },
    /** Where this one ends, how much room it could have, and how wide it is by itself, once everything else stands still. */
    room(node: HTMLElement) {
      sync();
      const cell = cells.get(node);
      if (!cell) return;
      const others = sum('left', 'target') + sum('right', 'target', (other) => other !== node);
      const after = bar.offsetWidth - room.end + sum('right', 'target', follows(node));
      return { after, most: room.end - room.start - others, natural: cell.natural, now: cell.width.value };
    },
    /** Whether what is open has too little room, or leaves less than this in the middle. */
    isCrowded(least: number) {
      settle();
      const wide = [...bar.querySelectorAll<HTMLElement>('[data-bar-cell][data-wide] :is(.bar-line, .bar-task)')];
      const isCut = wide.some(({ scrollWidth, clientWidth }) => scrollWidth > clientWidth + 1);
      sync();
      return isCut || room.end - room.start - sum('left', 'target') - sum('right', 'target') < least;
    },
    giveBack() {
      if (!lent) return;
      lent = undefined;
      sync();
    },
    dispose() {
      bar.removeEventListener('animationend', entered);
      stop();
      settle();
    },
  };
}
export type BarMotion = ReturnType<typeof createBarMotion>;
