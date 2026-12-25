import { dockEdge, dockPositionAt, dockStretch } from '@/desktop/dock-geometry';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { clamp, frameSeconds, rubber, Spring } from '@/desktop/spring';
import { selectionBounds } from './selection-bounds';

type Bounds = NonNullable<ReturnType<typeof selectionBounds>>;
type Kind = 'framed' | 'separate' | 'open';
type Choice = { button: HTMLButtonElement; bounds: Bounds };

const activeSelector = ':scope > button:is([aria-pressed="true"],[aria-selected="true"],[data-state="active"],[data-selection-active="true"])';
const slop = { grab: 4, slide: 7, pull: 14, still: 24 };
const reach = { across: 7, along: 12 };
// Critically damped, so nothing overshoots.
const calm = { stiffness: 575, damping: 48 };
const pixels = (value: string) => Number.parseFloat(value) || 0;
const clear = /^transparent$|^rgba\(.*, 0\)$|\/ 0\)$/;
const bordered = (element: HTMLElement) => {
  const { borderTopWidth, borderTopColor } = getComputedStyle(element);
  return pixels(borderTopWidth) > 0 && !clear.test(borderTopColor);
};
// Past the first or last choice the selection squashes instead of leaving.
const within = (value: number, low: number, high: number) =>
  value < low ? low + rubber(value - low, 3) : value > high ? high + rubber(value - high, 3) : value;

const scrollsSideways = (element: HTMLElement) => {
  for (let node: HTMLElement | null = element, depth = 0; node && depth < 3; node = node.parentElement, depth++)
    if (node.scrollWidth > node.clientWidth + 1 && /^(auto|scroll)$/.test(getComputedStyle(node).overflowX)) return true;
  return false;
};

export function createSelectionMotion(element: HTMLElement, pill: HTMLElement) {
  const left = new Spring(0, 420, 30);
  const right = new Spring(0, 420, 30);
  const top = new Spring(0, 420, 30);
  const bottom = new Spring(0, 420, 30);
  const press = new Spring(0, 420, 24);
  const pull = new Spring(0, 260, 19);
  const rise = new Spring(0, 260, 17);
  const pop = new Spring(0, calm.stiffness, calm.damping);
  const edges = [left, right, top, bottom];
  const springs = [...edges, press, pull, rise, pop];
  let active: HTMLButtonElement | null = null;
  let stretch = 1;
  let kind: Kind = 'open';
  let limits = { left: 0, right: 0, top: 0, bottom: 0 };
  let frame = 0;
  let last = 0;
  let resync: number | undefined;
  let suppress = false;
  let drag: {
    x: number;
    y: number;
    id: number;
    held: boolean;
    moved: boolean;
    sliding: boolean;
    button: HTMLButtonElement;
    choices: Choice[];
    row: boolean;
    hot: HTMLButtonElement | null;
  } | null = null;

  const layout = () => {
    const style = getComputedStyle(element);
    const borderX = pixels(style.borderLeftWidth);
    const borderY = pixels(style.borderTopWidth);
    const outer = style.boxSizing === 'border-box';
    return {
      width: pixels(style.width) + (outer ? 0 : pixels(style.paddingLeft) + pixels(style.paddingRight) + borderX + pixels(style.borderRightWidth)),
      height: pixels(style.height) + (outer ? 0 : pixels(style.paddingTop) + pixels(style.paddingBottom) + borderY + pixels(style.borderBottomWidth)),
      borderX,
      borderY,
      scrollX: element.scrollLeft,
      scrollY: element.scrollTop,
    };
  };
  // Labels undo the frame's stretch around their own centre, so their boxes
  // must be read back at the frame's scale.
  const read = (button: HTMLElement, group: DOMRect, size: ReturnType<typeof layout>) => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return selectionBounds(group, { x, y: y + (height - height * stretch) / 2, width, height: height * stretch }, size);
  };
  const choices = () => {
    const group = element.getBoundingClientRect();
    const size = layout();
    return [...element.querySelectorAll<HTMLButtonElement>(':scope > button')].flatMap((button): Choice[] => {
      const bounds = read(button, group, size);
      return bounds ? [{ button, bounds }] : [];
    });
  };
  const inRow = (list: readonly Choice[]) => {
    const middle = (bounds: Bounds) => bounds.y + bounds.height / 2;
    const first = list[0];
    return Boolean(first) && list.every(({ bounds }) => Math.abs(middle(bounds) - middle(first?.bounds ?? bounds)) < 3);
  };

  const draw = () => {
    const { grow, shift } = dockStretch(rise.value);
    const height = element.offsetHeight;
    stretch = height ? 1 + grow / height : 1;
    const resting = Math.abs(stretch - 1) < 0.0005 && Math.abs(pull.value) < 0.01 && Math.abs(shift) < 0.01;
    if (resting) {
      stretch = 1;
      element.style.removeProperty('translate');
      element.style.removeProperty('--orbis-selection-stretch');
      element.removeAttribute('data-selection-stretched');
    } else {
      element.style.translate = `${pull.value}px ${shift}px`;
      element.style.setProperty('--orbis-selection-stretch', String(stretch));
      element.setAttribute('data-selection-stretched', '');
    }
    const puff = press.value * 1.5 - pop.value * 2;
    const x = within(left.value, limits.left, limits.right);
    const y = within(top.value, limits.top, limits.bottom);
    pill.style.left = `${x - puff}px`;
    pill.style.top = `${y - puff}px`;
    pill.style.width = `${Math.max(0, within(right.value, limits.left, limits.right) - x + puff * 2)}px`;
    pill.style.height = `${Math.max(0, within(bottom.value, limits.top, limits.bottom) - y + puff * 2)}px`;
    pill.style.opacity = String(1 - clamp(pop.value) * 0.5);
  };
  const tick = (now: number) => {
    const seconds = frameSeconds(now, last);
    last = now;
    const still = prefersReducedMotion();
    let busy = false;
    for (const spring of springs) busy = spring.step(seconds, still) || busy;
    draw();
    frame = busy ? requestAnimationFrame(tick) : 0;
  };
  const wake = () => {
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  };

  const target = ({ x, y, width, height }: Bounds) => {
    left.target = x;
    right.target = x + width;
    top.target = y;
    bottom.target = y + height;
  };
  // In a joined switch the leading edge sets off first and the trailing edge
  // catches up. Lists and loose tabs keep the selection's size as it glides.
  const aim = (bounds: Bounds) => {
    if (kind !== 'framed') {
      for (const edge of edges) Object.assign(edge, calm);
      target(bounds);
      wake();
      return;
    }
    for (const [near, far, middle] of [
      [left, right, bounds.x + bounds.width / 2],
      [top, bottom, bounds.y + bounds.height / 2],
    ] as const) {
      const forward = middle > (near.target + far.target) / 2;
      const [front, rear] = forward ? [far, near] : [near, far];
      front.stiffness = 430;
      front.damping = 29;
      rear.stiffness = 170;
      rear.damping = 19;
    }
    target(bounds);
    wake();
  };
  const follow = (bounds: Bounds) => {
    for (const spring of edges) {
      spring.stiffness = 560;
      spring.damping = 36;
    }
    target(bounds);
    wake();
  };

  // Buttons with their own outlines have no track to slide along.
  const kindOf = (list: readonly Choice[], pressed: ReadonlySet<HTMLButtonElement>): Kind => {
    if (element.hasAttribute('data-selection-joined') || bordered(element)) return 'framed';
    return list.some(({ button }) => !pressed.has(button) && bordered(button)) ? 'separate' : 'open';
  };

  const measure = () => {
    const list = choices();
    const pressed = new Set(element.querySelectorAll<HTMLButtonElement>(activeSelector));
    const selected = list.filter(({ button }) => pressed.has(button));
    const next = selected.length === 1 ? selected[0] : undefined;
    // A choice that was just left may still be fading its outline back in.
    if (!active || active === next?.button) kind = kindOf(list, pressed);
    const scrolls = scrollsSideways(element);
    const draggable =
      kind !== 'separate' && list.length > 1 && !scrolls && !list.every(({ bounds }) => Math.abs(bounds.x - (list[0]?.bounds.x ?? 0)) < 3);
    element.toggleAttribute('data-selection-drag', draggable);
    element.toggleAttribute('data-selection-loose', kind !== 'framed' && !scrolls);
    limits = {
      left: Math.min(...list.map(({ bounds }) => bounds.x)),
      right: Math.max(...list.map(({ bounds }) => bounds.x + bounds.width)),
      top: Math.min(...list.map(({ bounds }) => bounds.y)),
      bottom: Math.max(...list.map(({ bounds }) => bounds.y + bounds.height)),
    };
    pill.hidden = !next;
    if (!next) {
      active = null;
      element.removeAttribute('data-selection-ready');
      return;
    }
    element.setAttribute('data-selection-ready', 'true');
    if (drag?.sliding) return;
    const settled = edges.every((edge) => edge.value === edge.target);
    if (kind === 'separate' || !active || (active === next.button && settled)) {
      target(next.bounds);
      for (const edge of edges) edge.snap();
      if (kind === 'separate' && active && active !== next.button && !prefersReducedMotion()) {
        pop.value = 1;
        wake();
      }
      draw();
    } else if (active === next.button) {
      target(next.bounds);
      wake();
    } else aim(next.bounds);
    active = next.button;
  };

  const heat = (button: HTMLButtonElement | null) => {
    if (!drag || drag.hot === button) return;
    drag.hot?.removeAttribute('data-selection-hot');
    button?.setAttribute('data-selection-hot', '');
    drag.hot = button;
  };
  const cool = () => {
    for (const button of element.querySelectorAll('[data-selection-hot]')) button.removeAttribute('data-selection-hot');
    element.removeAttribute('data-selection-sliding');
    element.style.removeProperty('--orbis-selection-on');
    element.style.removeProperty('--orbis-selection-off');
  };
  const startSliding = (list: readonly Choice[]) => {
    const other = list.find(({ button }) => button !== active)?.button;
    if (active) element.style.setProperty('--orbis-selection-on', getComputedStyle(active).color);
    if (other) element.style.setProperty('--orbis-selection-off', getComputedStyle(other).color);
    element.setAttribute('data-selection-sliding', '');
  };

  const down = (event: PointerEvent) => {
    suppress = false;
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button') : null;
    if (!button || button.parentElement !== element || button.disabled || event.button !== 0 || !event.isPrimary) return;
    if (!active || !element.hasAttribute('data-selection-drag')) return;
    const list = choices().filter((choice) => !choice.button.disabled);
    drag = {
      x: event.clientX,
      y: event.clientY,
      id: event.pointerId,
      held: false,
      moved: false,
      sliding: false,
      button,
      choices: list,
      row: inRow(list),
      hot: null,
    };
    press.target = 1;
    wake();
  };
  const move = (event: PointerEvent) => {
    if (!drag || drag.id !== event.pointerId) return;
    const across = Math.abs(event.clientX - drag.x);
    const along = Math.abs(event.clientY - drag.y);
    if (!drag.held) {
      if (Math.max(across, along) < slop.grab) return;
      drag.held = true;
      drag.button.setPointerCapture(drag.id);
    }
    if (!drag.sliding && across >= slop.slide && across > along) {
      drag.sliding = true;
      startSliding(drag.choices);
    }
    drag.moved ||= drag.sliding || along >= slop.pull;
    // A finger going up or down usually wants to scroll the page. Stretch
    // only once the browser has clearly left the gesture alone.
    if (kind === 'framed' && !prefersReducedMotion() && (event.pointerType === 'mouse' || drag.sliding || along >= slop.still))
      rise.target = rubber(event.clientY - drag.y, reach.along);
    wake();
    if (!drag.sliding) return;
    const group = element.getBoundingClientRect();
    const size = layout();
    const at = selectionBounds(group, { x: event.clientX, y: event.clientY, width: 1, height: 1 }, size);
    if (!at) return;
    if (kind === 'framed' && !prefersReducedMotion()) {
      const over = at.x < 0 ? at.x : at.x > size.width ? at.x - size.width : 0;
      pull.target = Math.sign(over) * Math.min(reach.across, Math.abs(over) * 0.18);
    }
    const distance = ({ bounds }: Choice) => Math.hypot(bounds.x + bounds.width / 2 - at.x, drag?.row ? 0 : bounds.y + bounds.height / 2 - at.y);
    const nearest = drag.choices.reduce<Choice | undefined>(
      (best, choice) => (best && distance(best) <= distance(choice) ? best : choice),
      undefined,
    );
    if (!nearest) return;
    if (drag.row) {
      const row = [...drag.choices].sort((a, b) => a.bounds.x - b.bounds.x);
      const starts = row.map(({ bounds }) => bounds.x);
      const widths = row.map(({ bounds }) => bounds.width);
      const position = dockPositionAt(starts, widths, at.x);
      const x = dockEdge(starts, widths, position, false);
      follow({ ...nearest.bounds, x, width: dockEdge(starts, widths, position, true) - x });
    } else if (drag.hot !== nearest.button) aim(nearest.bounds);
    heat(nearest.button);
  };
  const release = (event: PointerEvent) => {
    if (!drag || drag.id !== event.pointerId) return;
    const { moved, sliding, hot, choices: list } = drag;
    const cancelled = event.type === 'pointercancel';
    drag = null;
    press.target = 0;
    pull.target = 0;
    rise.target = 0;
    cool();
    wake();
    if (moved) suppress = !cancelled;
    if (!sliding) return;
    const chosen = list.find(({ button }) => button === (cancelled ? active : hot)) ?? list.find(({ button }) => button === active);
    if (chosen) aim(chosen.bounds);
    if (!chosen || chosen.button === active) return;
    // Tabs choose on focus, every other switch on click.
    chosen.button.focus({ preventScroll: true });
    if (!chosen.button.matches('[aria-selected="true"], [data-state="active"]')) chosen.button.click();
    window.clearTimeout(resync);
    // A choice that was refused hands the selection back.
    resync = window.setTimeout(() => {
      const current = drag ? undefined : choices().find(({ button }) => button === active);
      if (current && Math.abs(current.bounds.x - left.target) + Math.abs(current.bounds.y - top.target) > 1) aim(current.bounds);
    }, 700);
  };
  const click = (event: MouseEvent) => {
    if (!suppress || !event.detail) return;
    suppress = false;
    event.preventDefault();
    event.stopPropagation();
  };

  element.addEventListener('pointerdown', down);
  element.addEventListener('pointermove', move);
  element.addEventListener('pointerup', release);
  element.addEventListener('pointercancel', release);
  window.addEventListener('pointerup', release);
  element.addEventListener('click', click, true);

  return {
    measure,
    dispose() {
      cancelAnimationFrame(frame);
      window.clearTimeout(resync);
      cool();
      element.removeEventListener('pointerdown', down);
      element.removeEventListener('pointermove', move);
      element.removeEventListener('pointerup', release);
      element.removeEventListener('pointercancel', release);
      window.removeEventListener('pointerup', release);
      element.removeEventListener('click', click, true);
    },
  };
}
