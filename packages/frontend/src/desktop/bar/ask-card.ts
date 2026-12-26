import { clamp, mix, smooth } from '../spring';

/** Where the card grows from and to. The heights are those of its first line and of its last one. */
export type CardPlace = {
  from: { left: number; top: number; width: number; height: number; radius: number };
  left: number;
  top: number;
  width: number;
  radius: number;
  inset: number;
  edge: number;
  head: number;
  foot: number;
  /** The words of the field, measured against those of the card. */
  scale: number;
  isPhone: boolean;
};

export function measureCard(field: DOMRect, bar: DOMRect, radius: number): CardPlace {
  const isPhone = window.innerWidth <= 760;
  const width = isPhone ? bar.width : Math.min(756, bar.width);
  const inset = isPhone ? 14 : 18;
  return {
    from: { left: field.left, top: field.top, width: field.width, height: field.height, radius },
    left: bar.left + (bar.width - width) / 2,
    top: bar.top,
    width,
    radius: isPhone ? 20 : 24,
    inset,
    edge: isPhone ? 20 : 28,
    head: 36 + 2 * inset,
    foot: 32 + 2 * inset,
    scale: isPhone ? 13 / 18 : 15 / 24,
    isPhone,
  };
}

const pixels = (value: number) => `${value.toFixed(2)}px`;
const parts = new WeakMap<HTMLElement, Map<string, HTMLElement>>();
const partsOf = (box: HTMLElement) => {
  let found = parts.get(box);
  if (!found) {
    found = new Map([...box.querySelectorAll<HTMLElement>('[data-piece]')].map((element) => [element.dataset.piece ?? '', element]));
    parts.set(box, found);
  }
  return found;
};

/**
 * Draws the card at one moment of its way out of the field. It is moved by its edges and never by a transform, because the glass
 * takes the wallpaper from where it stands on the screen.
 */
export function drawCard(box: HTMLElement, at: CardPlace, open: number, more: number, options: { closing: boolean; same: boolean }) {
  const { from } = at;
  const p = Math.max(0, open);
  const held = clamp(p);
  const height = Math.max(from.height, from.height + more);
  const left = mix(from.left, at.left, p);
  const right = mix(from.left + from.width, at.left + at.width, p);
  const radius = mix(from.radius, at.radius, held);
  const { style } = box;
  style.left = pixels(left);
  style.top = pixels(mix(from.top, at.top, p));
  style.width = pixels(right - left);
  style.height = pixels(height);
  style.borderRadius = pixels(radius);
  const piece = partsOf(box);
  const put = (name: string, opacity: number, transform?: string) => {
    const element = piece.get(name);
    if (!element) return;
    element.style.opacity = opacity.toFixed(3);
    if (transform !== undefined) element.style.transform = transform;
  };
  const late = smooth(0.35, 0.9, p);
  put('shade', held);
  put('glass', Math.max(smooth(0, 0.22, p), smooth(2, 44, height - from.height)));
  put('chip', 1 - smooth(0.1, 0.6, p));
  put('edge', smooth(0.3, 0.9, p));
  put('face', 1 - smooth(0.05, 0.4, p));
  put(
    'lens',
    options.same || at.isPhone ? 1 : smooth(0.25, 0.7, p),
    `translate(${pixels(mix(12, at.edge - 2, p))}, ${pixels(mix((from.height - 20) / 2, at.inset + 8, p))})`,
  );
  put(
    'title',
    options.same ? 1 : smooth(0.3, 0.75, p),
    `translate(${pixels(mix(42, at.edge + 30, p))}, ${pixels(mix((from.height - 36) / 2, at.inset, p))}) scale(${mix(at.scale, 1, p).toFixed(4)})`,
  );
  const title = piece.get('title');
  if (title) {
    title.style.letterSpacing = `${mix(0, -0.035, held).toFixed(4)}em`;
    title.style.fontWeight = String(Math.round(mix(500, 600, held)));
  }
  put('end', smooth(0.6, 1, p));
  put('foot', late);
  put('body', options.closing ? late : 1);
  for (const name of ['body', 'foot']) {
    const element = piece.get(name);
    if (element) element.style.left = pixels(at.left - left);
  }
  return radius;
}
