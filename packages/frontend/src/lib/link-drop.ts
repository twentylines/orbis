import { prefersReducedMotion } from '@/desktop/motion-setting';
import './link-drop.css';

const height = 24;
const gap = 10;
const margin = 8;
const delay = 90;
// The sheet of glass that the drop is cut from, with the foot at its lower middle.
const sheet = { x: 320, y: 56 };

type Spring = { at: number; speed: number; to: number };

const step = (spring: Spring, stiffness: number, damping: number, seconds: number) => {
  spring.speed += ((spring.to - spring.at) * stiffness - spring.speed * damping) * seconds;
  spring.at += spring.speed * seconds;
};
const settled = ({ at, speed, to }: Spring) => Math.abs(to - at) < 0.004 && Math.abs(speed) < 0.02;
const mix = (from: number, to: number, part: number) => from + (to - from) * part;
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));
const wallpaper = ['image', 'fit', 'filter', 'scale', 'position', 'dim']
  .map((name) => `--orbis-wallpaper-${name}`)
  .concat('--workspace-wallpaper-dim');
const clear = /^(?:transparent|.*[,/] ?0\))$/;
const still = () => prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low';

/** Outline of the drop, its neck and its foot, left open along the edge that it grows from. */
export function dropOutline(out: number, width: number, lean: number, speed = 0, spread = 15) {
  const grown = clamp(out, 0, 1.2);
  const squash = clamp(speed * 0.012, -0.14, 0.14);
  const half = (mix(10, width, Math.min(grown, 1) ** 1.5) * (1 - squash)) / 2;
  const tall = height * Math.min(grown * 1.35, 1) * (1 + squash);
  const lift = gap * grown;
  const round = Math.min(tall / 2, half);
  const early = Math.min(grown * 3, 1);
  const foot = spread * early;
  const waist = Math.min(mix(6, 2.2, grown), 15 * early);
  const shoulder = Math.max(Math.min(half - round, 13), 0) + waist;
  const neck = clamp(0, lean - half + shoulder, lean + half - shoulder);
  const middle = neck / 2;
  const x = (value: number) => (value + sheet.x).toFixed(2);
  const y = (value: number) => (value + sheet.y).toFixed(2);
  const [top, base] = [-lift - tall, -lift];
  const [left, right] = [lean - half, lean + half];
  const arc = `A${round.toFixed(2)} ${(tall / 2).toFixed(2)} 0 0 1`;
  const path = [
    `M${x(-foot)} ${y(0)}C${x(-foot * 0.4)} ${y(0)} ${x(middle - waist)} ${y(base * 0.12)} ${x(middle - waist)} ${y(base / 2)}`,
    `C${x(middle - waist)} ${y(base * 0.88)} ${x(neck - shoulder * 0.4)} ${y(base)} ${x(Math.max(neck - shoulder, left + round))} ${y(base)}`,
    `L${x(left + round)} ${y(base)}${arc} ${x(left + round)} ${y(top)}`,
    `L${x(right - round)} ${y(top)}${arc} ${x(right - round)} ${y(base)}`,
    `L${x(Math.min(neck + shoulder, right - round))} ${y(base)}`,
    `C${x(neck + shoulder * 0.4)} ${y(base)} ${x(middle + waist)} ${y(base * 0.88)} ${x(middle + waist)} ${y(base / 2)}`,
    `C${x(middle + waist)} ${y(base * 0.12)} ${x(foot * 0.4)} ${y(0)} ${x(foot)} ${y(0)}`,
  ].join('');
  return { path, centre: (top + base) / 2 };
}

function createDrop() {
  const root = document.createElement('div');
  root.className = 'orbis-link-drop';
  root.setAttribute('part', 'link.drop');
  root.setAttribute('aria-hidden', 'true');
  const glass = document.createElement('div');
  const material = document.createElement('div');
  glass.append(material);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  const label = document.createElement('span');
  svg.append(shape);
  root.append(glass, svg, label);
  for (const part of [glass, svg]) Object.assign(part.style, { left: `${-sheet.x}px`, top: `${-sheet.y}px` });

  const out: Spring = { at: 0, speed: 0, to: 0 };
  const lean: Spring = { at: 0, speed: 0, to: 0 };
  let link: HTMLElement | undefined;
  let timer = 0;
  let frame = 0;
  let before = 0;
  let foot = 0;
  let width = 0;
  let mouse = 0;
  let under = false;
  let edge = 0;
  let spread = 15;

  // The drop is part of what it grows from, so it wears the same edge and text colour, and the
  // same fill over the same layers: wallpaper, page, and every card around the link.
  const dress = (source: HTMLElement) => {
    const { backgroundColor, backgroundImage, borderTopColor, borderTopStyle, borderTopWidth, color } = getComputedStyle(source);
    const edge = borderTopStyle === 'none' ? 0 : Number.parseFloat(borderTopWidth) || 0;
    const plain = clear.test(backgroundColor) && backgroundImage === 'none' && !edge;
    const layers = backgroundImage === 'none' ? [] : [backgroundImage];
    for (let part: HTMLElement | null = source; part && !part.matches('.desktop, body'); part = part.parentElement) {
      const colour = getComputedStyle(part).backgroundColor;
      if (!clear.test(colour)) layers.push(`linear-gradient(${colour}, ${colour})`);
    }
    material.style.setProperty('--drop-fill', layers.join(', ') || 'none');
    Object.assign(shape.style, plain ? { stroke: '', strokeWidth: '' } : { stroke: borderTopColor, strokeWidth: `${edge}px` });
    label.style.color = plain ? '' : color;
    return plain ? undefined : edge;
  };
  const draw = () => {
    if (!link?.isConnected) out.to = 0;
    const box = link?.isConnected ? link.getBoundingClientRect() : undefined;
    if (box) {
      const x = box.left + foot;
      const worn = dress(link as HTMLElement);
      edge = worn ?? 0;
      spread = worn === undefined ? 0.5 : 15;
      const below = box.top < height + gap + margin;
      root.style.transform = `translate(${x}px, ${below ? box.bottom - edge / 2 : box.top + edge / 2}px)`;
      under = below;
      const top = below ? box.bottom - edge / 2 - 2 : box.top + edge / 2 - sheet.y;
      material.style.setProperty('--drop-inset', `${-top}px auto auto ${sheet.x - x}px`);
      const wanted = clamp((mouse - x) * 0.14, -9, 9);
      lean.to = clamp(wanted, margin + width / 2 - x, window.innerWidth - margin - width / 2 - x);
    }
    const { path, centre } = dropOutline(out.at, width, lean.at, out.speed, spread);
    const below = under;
    shape.setAttribute('d', path);
    glass.style.clipPath = `path('${path}v${edge}H${sheet.x - spread}Z')`;
    root.dataset.below = String(below);
    label.style.transform = `translate(${lean.at}px, ${below ? -centre : centre}px) translate(-50%, -50%) scale(${clamp(out.at, 0.4, 1.08)})`;
    label.style.opacity = String(clamp((out.at - 0.45) * 2.4, 0, 1));
  };
  const finish = () => {
    frame = 0;
    before = 0;
    if (out.to === 0) {
      root.remove();
      link = undefined;
    }
  };
  const tick = (now: number) => {
    const passed = Math.min(before ? (now - before) / 1000 : 1 / 60, 0.05);
    before = now;
    for (let left = passed; left > 0; left -= 1 / 240) {
      const part = Math.min(left, 1 / 240);
      step(out, out.to ? 420 : 340, out.to ? 17 : 27, part);
      step(lean, 190, 13, part);
      if (!out.to && out.at < 0) Object.assign(out, { at: 0, speed: 0 });
    }
    draw();
    if ((out.to === 0 && out.at < 0.02) || (settled(out) && settled(lean))) finish();
    else frame = requestAnimationFrame(tick);
  };
  const run = () => {
    if (still()) {
      Object.assign(out, { at: out.to, speed: 0 });
      draw();
      Object.assign(lean, { at: lean.to, speed: 0 });
      draw();
      cancelAnimationFrame(frame);
      finish();
    } else if (!frame) frame = requestAnimationFrame(tick);
  };
  const open = (next: HTMLElement, text: string) => {
    if (next !== link) {
      const box = next.getBoundingClientRect();
      foot = box.width > 160 ? clamp(mouse - box.left, 20, box.width - 20) : box.width / 2;
      label.textContent = text;
      Object.assign(out, { at: 0, speed: 0 });
      link = next;
      const desktop = getComputedStyle(document.querySelector('.desktop') ?? document.documentElement);
      for (const name of wallpaper) material.style.setProperty(name, desktop.getPropertyValue(name));
      document.body.append(root);
      width = Math.ceil(label.offsetWidth) + 20;
      draw();
      Object.assign(lean, { at: lean.to, speed: 0 });
    }
    out.to = 1;
    run();
  };

  return {
    enter(next: HTMLElement, text: string, x: number) {
      mouse = x;
      clearTimeout(timer);
      timer = window.setTimeout(() => next.matches(':hover') && open(next, text), delay);
    },
    move(x: number) {
      mouse = x;
      if (link && out.to) run();
    },
    leave() {
      clearTimeout(timer);
      if (!link || !out.to) return;
      out.to = 0;
      run();
    },
    remove() {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      root.remove();
      link = undefined;
    },
  };
}

let drop: ReturnType<typeof createDrop> | undefined;
export const linkDrop = () => {
  drop ??= createDrop();
  return drop;
};
