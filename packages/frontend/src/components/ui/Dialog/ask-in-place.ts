import { roomBetweenBars } from '@/desktop/bar-room';
import { type Box, cornerWhile, giveWay, lineBesides, placeBesides, placeInMenu, type Room } from './in-place-layout';
import { wasDeclined } from './pressed';

const inset = 8;
const lineHeight = 40;
const longestLine = 64;
/** A second click of a double click must not answer what the first one asked. */
const deaf = { line: 250, tall: 450 };

const boxOf = (node: Element): Box => {
  const { left, top, width, height } = node.getBoundingClientRect();
  return { left, top, width, height };
};
const between = (from: Box, to: Box, at: number): Box => ({
  left: from.left + (to.left - from.left) * at,
  top: from.top + (to.top - from.top) * at,
  width: Math.max(0, from.width + (to.width - from.width) * at),
  height: Math.max(0, from.height + (to.height - from.height) * at),
});
const differs = (one: Box, other: Box) => (['left', 'top', 'width', 'height'] as const).some((edge) => Math.abs(one[edge] - other[edge]) > 0.5);

function opacityOf(color: string) {
  const alpha = color.startsWith('rgb(') && !color.includes('/') ? undefined : /[,/]\s*([\d.]+)%?\)$/.exec(color)?.[1];
  return alpha === undefined ? 1 : Number(alpha);
}

function wordsOf(control: HTMLElement) {
  const texts = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const words = node.textContent?.trim();
    if (!words || node.parentElement?.closest('.visually-hidden')) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    return { words, box: typeof range.getBoundingClientRect === 'function' ? boxOf(range as unknown as Element) : undefined };
  }
  return undefined;
}

/** A part of a segmented control opens over all of its frame. */
function frameOf(control: HTMLElement): Box {
  const at = boxOf(control);
  const frame = control.parentElement && boxOf(control.parentElement);
  if (!frame || at.top - frame.top > 6 || at.top < frame.top || frame.height - at.height > 12) return at;
  const right = at.left + at.width;
  const outer = frame.left + frame.width;
  const left = at.left - frame.left <= 6 ? frame.left : at.left;
  return { left, top: frame.top, width: (outer - right <= 6 ? outer : right) - left, height: frame.height };
}

const parts = (panel: HTMLElement) =>
  [...panel.children].filter(
    (child): child is HTMLElement => child instanceof HTMLElement && !child.hidden && !child.matches('.modal-status, .orbis-ask-icon'),
  );

/** One line has room for a heading, a few words and two answers, and for nothing else. */
const fitsOneLine = (panel: HTMLElement, inMenu: boolean) =>
  parts(panel).every(
    (part) =>
      part.matches('.orbis-dialog-header, .orbis-action-choices') ||
      (!inMenu && part.matches('.modal-body') && !part.childElementCount && (part.textContent?.length ?? 0) <= longestLine),
  );

function roomFor(control: HTMLElement): Room {
  const viewport = window.visualViewport;
  const bars = roomBetweenBars(control);
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const room = {
    left: Math.max(left, bars.left) + inset,
    top: Math.max(top, bars.top) + inset,
    right: Math.min(left + (viewport?.width ?? window.innerWidth), bars.right) - inset,
    bottom: Math.min(top + (viewport?.height ?? window.innerHeight), bars.bottom) - inset,
  };
  const around = control.closest('.modal-content, .desktop-window-content')?.getBoundingClientRect();
  if (around?.width) {
    room.left = Math.max(room.left, around.left + inset);
    room.right = Math.min(room.right, around.right - inset);
  }
  return room;
}

/** Overshoots a little and settles after about half a second, like every other movement of Orbis. */
function spring(value: number) {
  return {
    value,
    speed: 0,
    target: value,
    step(seconds: number) {
      for (let left = seconds; left > 0; left -= 1 / 240) {
        const part = Math.min(left, 1 / 240);
        this.speed += (300 * (this.target - this.value) - 21.2 * this.speed) * part;
        this.value += this.speed * part;
      }
      if (Math.abs(this.target - this.value) < 0.0015 && Math.abs(this.speed) < 0.02) this.settle();
    },
    settle() {
      this.value = this.target;
      this.speed = 0;
    },
    get rests() {
      return this.value === this.target && this.speed === 0;
    },
  };
}

const returning = new WeakMap<HTMLElement, () => void>();

/** Lets a control become its own question. What stands around it gives way, and comes back when that is answered. */
export function askInPlace(panel: HTMLElement, control: HTMLElement, { width, still }: { width: number; still: () => boolean }) {
  const menu = control.closest<HTMLElement>('[role="menu"]');
  returning.get(menu ?? control)?.();

  const opened = performance.now();
  const look = getComputedStyle(control);
  const own = menu ? getComputedStyle(menu) : look;
  const words = wordsOf(control);
  const start = boxOf(control);
  const heading = panel.querySelector<HTMLElement>('.modal-title');
  const isSameWord = Boolean(words && heading?.textContent?.trim().startsWith(words.words));
  const picture = menu ? control.querySelector('svg') : null;
  const icon = picture && document.createElement('span');
  if (icon) {
    icon.className = 'orbis-ask-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.append(picture.cloneNode(true));
    icon.style.left = `${picture.getBoundingClientRect().left - start.left}px`;
    icon.style.height = `${start.height}px`;
    panel.append(icon);
  }
  const wordsStart = words?.box?.width ? words.box.left - start.left : 0;
  const set = (name: string, value: string) => panel.style.setProperty(`--ask-${name}`, value);
  set('ink', own.color);
  set('fill', menu ? 'transparent' : look.backgroundColor);
  set('on', !menu && opacityOf(look.backgroundColor) > 0.6 ? look.backgroundColor : 'rgb(from var(--desktop-surface) r g b / 1)');
  set('edge', menu ? 'transparent' : look.borderTopColor);
  set('start', `${menu ? wordsStart : 15}px`);
  set('label', `${words?.box?.width ?? 0}px`);
  panel.toggleAttribute('data-in-menu', Boolean(menu));
  panel.toggleAttribute('data-same-word', isSameWord);

  const size = spring(0);
  const around = spring(0);
  let shape: 'line' | 'tall' = 'tall';
  let way: ReturnType<typeof giveWay> | undefined;
  /** Where it ends. A control that grows itself is followed instead. */
  let end: Box | undefined;
  let from: Box | undefined;
  let last = start;
  let covered: Element[] = [];
  let slide = 0;
  let shown = false;
  let swapped = false;
  let ended = false;
  let frame: number | undefined;
  let before = 0;

  const cover = (next: Element[]) => {
    for (const node of covered) if (!next.includes(node)) node.removeAttribute('data-ask-covered');
    for (const node of next) node.setAttribute('data-ask-covered', '');
    covered = next;
  };

  const natural = (as: 'line' | 'tall', wide?: number) => {
    const { width: oldWidth, height: oldHeight, maxHeight } = panel.style;
    panel.dataset.inPlace = as;
    set('width', wide ? `${wide}px` : 'max-content');
    Object.assign(panel.style, { width: wide ? `${wide}px` : 'max-content', height: 'auto', maxHeight: 'none' });
    const box = { width: Math.ceil(panel.offsetWidth), height: Math.ceil(panel.offsetHeight) };
    Object.assign(panel.style, { width: oldWidth, height: oldHeight, maxHeight });
    return box;
  };

  function arrange() {
    const room = roomFor(control);
    const at = boxOf(control);
    const fits = fitsOneLine(panel, Boolean(menu));
    const lineAt = (height: number) => {
      set('answer', `${height - (height >= 44 ? 10 : 6)}px`);
      set('gap', `${height >= 44 ? 5 : 3}px`);
      set('line', `${height}px`);
      return fits ? natural('line').width : undefined;
    };
    const lowest = Math.max(lineHeight, at.height);
    way?.release();
    way = undefined;
    end = undefined;
    let covers: Element[] = [];
    if (menu) {
      const plan = placeInMenu(menu, control, room, lineAt(at.height), (wide) => natural('tall', wide).height);
      shape = plan.shape;
      way = plan.way;
      end = plan.end;
      covers = plan.covers;
      panel.toggleAttribute('data-whole-menu', plan.isWhole);
      menu.setAttribute('data-ask', plan.isWhole ? 'whole' : 'entry');
    } else {
      const narrow = lineAt(at.height);
      way = narrow ? giveWay(control, narrow) : undefined;
      if (way) shape = 'line';
      else {
        const line = lineAt(lowest);
        const besides = line ? lineBesides(at, line, lowest, room) : undefined;
        shape = besides ? 'line' : 'tall';
        const wide = Math.min(width, room.right - room.left);
        end = besides ?? placeBesides(frameOf(control), { width: wide, height: natural('tall', wide).height }, room);
        covers = [...(control.parentElement?.children ?? [])].filter((node) => {
          const box = node.getBoundingClientRect();
          if (node === control || !end || !box.width || !node.matches('button, a, .btn')) return false;
          return box.left < end.left + end.width && box.right > end.left && box.top < end.top + end.height && box.bottom > end.top;
        });
      }
      panel.toggleAttribute('data-over', !way);
    }
    panel.dataset.inPlace = shape;
    set('width', shape === 'tall' && end ? `${end.width}px` : 'auto');
    way?.apply(around.value);
    cover(covers);
  }

  function draw() {
    way?.apply(around.value);
    const live = control.isConnected && control.getClientRects().length ? boxOf(control) : last;
    const base = from ?? live;
    const box = end ? between(base, end, size.value) : live;
    if (menu && !panel.hasAttribute('data-whole-menu')) Object.assign(box, { left: live.left, width: live.width });
    if (control.isConnected) last = live;
    Object.assign(panel.style, {
      left: `${box.left}px`,
      top: `${box.top}px`,
      width: `${box.width}px`,
      height: `${box.height}px`,
    });
    set('radius', `${cornerWhile(look.borderTopLeftRadius, start, size.value)}px`);
    const seen = shown && size.target === 1 ? 1 : Math.min(1, Math.max(0, size.value));
    set('at', String(seen));
    set('slide', `${slide * (1 - seen)}px`);
  }

  function swap() {
    if (swapped) return;
    swapped = true;
    control.removeAttribute('data-asking');
    menu?.removeAttribute('data-ask');
    cover([]);
    panel.setAttribute('data-gone', '');
  }

  function finish() {
    if (ended) return;
    ended = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    swap();
    way?.release();
    returning.delete(menu ?? control);
  }

  function tick(now: number) {
    frame = undefined;
    const seconds = Math.min(0.05, Math.max(0, (now - before) / 1000));
    before = now;
    if (still()) {
      size.settle();
      around.settle();
    } else {
      size.step(seconds);
      around.step(seconds);
    }
    if (size.target === 0 && size.value < 0.05) swap();
    draw();
    if (!size.rests || !around.rests) return run();
    if (size.target === 0) return finish();
    shown = true;
    from = undefined;
    panel.removeAttribute('data-moving');
    settle();
  }

  function run() {
    if (frame !== undefined || ended) return;
    frame = requestAnimationFrame(tick);
  }

  function move(open: boolean) {
    size.target = around.target = open ? 1 : 0;
    if (open) {
      swapped = false;
      control.setAttribute('data-asking', '');
      panel.removeAttribute('data-gone');
    } else if (!shown) from = undefined;
    panel.setAttribute('data-moving', '');
    before = performance.now();
    if (still()) tick(before);
    else run();
  }

  /** What is written in it can change while it is open, for example when something failed. */
  function settle() {
    if (panel.dataset.state === 'closed' || !size.rests || !control.isConnected) return;
    const now = end ?? boxOf(control);
    const was = shape;
    const wasWay = way;
    around.settle();
    arrange();
    draw();
    const next = end ?? boxOf(control);
    if (was === shape && Boolean(wasWay) === Boolean(way) && !differs(now, next)) return;
    if (!end || still()) return;
    from = now;
    size.value = 0;
    size.target = 1;
    panel.setAttribute('data-moving', '');
    before = performance.now();
    draw();
    run();
  }

  arrange();
  if (isSameWord && heading && words?.box) {
    Object.assign(panel.style, { left: '0px', top: '0px', width: `${start.width}px`, height: 'auto' });
    slide = wordsStart - (heading.getBoundingClientRect().left - panel.getBoundingClientRect().left);
  }
  draw();
  returning.set(menu ?? control, finish);

  const state = new MutationObserver((changes) => {
    if (!changes.some(({ type }) => type === 'attributes')) return settle();
    const open = panel.dataset.state !== 'closed';
    if (open === (size.target === 1)) return;
    if (!open && (!control.isConnected || (menu && !wasDeclined(panel)))) {
      // The menu goes with its question.
      size.settle();
      panel.setAttribute('data-leaving', '');
      return;
    }
    move(open);
  });
  state.observe(panel, { attributes: true, attributeFilter: ['data-state'], childList: true });
  const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(settle) : undefined;
  for (const part of parts(panel)) sizes?.observe(part);
  const answer = (event: MouseEvent) => {
    if (!event.detail || performance.now() - opened > deaf[shape]) return;
    event.preventDefault();
    event.stopPropagation();
  };
  panel.addEventListener('click', answer, true);
  move(true);

  // A page can move its controls without an event, for example when a column beside them closes.
  let watching = requestAnimationFrame(function watch() {
    watching = requestAnimationFrame(watch);
    if (size.rests && around.rests && size.target === 1 && control.isConnected && control.getClientRects().length && differs(last, boxOf(control)))
      follow();
  });
  const follow = () => {
    if (!size.rests || size.target !== 1 || !control.isConnected) return;
    arrange();
    draw();
  };
  window.addEventListener('resize', follow);
  window.visualViewport?.addEventListener('resize', follow);

  return {
    dispose: () => {
      cancelAnimationFrame(watching);
      window.removeEventListener('resize', follow);
      window.visualViewport?.removeEventListener('resize', follow);
      state.disconnect();
      sizes?.disconnect();
      panel.removeEventListener('click', answer, true);
      icon?.remove();
      if (size.target === 1 || !control.isConnected) finish();
    },
  };
}
