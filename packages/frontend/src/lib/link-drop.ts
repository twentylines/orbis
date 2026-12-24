import { prefersReducedMotion } from '@/desktop/motion-setting';
import './link-drop.css';

const height = 24;
const gap = 10;
const margin = 8;
const delay = 90;

type Spring = { at: number; speed: number; to: number };

const step = (spring: Spring, stiffness: number, damping: number, seconds: number) => {
  spring.speed += ((spring.to - spring.at) * stiffness - spring.speed * damping) * seconds;
  spring.at += spring.speed * seconds;
};
const settled = ({ at, speed, to }: Spring) => Math.abs(to - at) < 0.004 && Math.abs(speed) < 0.02;
const mix = (from: number, to: number, part: number) => from + (to - from) * part;
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));
const still = () => prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low';

/** Outline of the drop, its neck and its foot. The foot rests at 0,0 and the drop hangs at negative y. */
export function dropOutline(out: number, width: number, lean: number, speed = 0) {
  const grown = clamp(out, 0, 1.2);
  const squash = clamp(speed * 0.012, -0.14, 0.14);
  const half = (mix(10, width, Math.min(grown, 1) ** 1.5) * (1 - squash)) / 2;
  const tall = height * Math.min(grown * 1.35, 1) * (1 + squash);
  const lift = gap * grown;
  const round = Math.min(tall / 2, half);
  const foot = 15 * Math.min(grown * 3, 1);
  const waist = Math.min(mix(6, 2.2, grown), foot);
  const shoulder = Math.max(Math.min(half - round, 13), 0) + waist;
  const neck = clamp(0, lean - half + shoulder, lean + half - shoulder);
  const middle = neck / 2;
  const n = (value: number) => value.toFixed(2);
  const [top, base] = [-lift - tall, -lift];
  const [left, right] = [lean - half, lean + half];
  const path = [
    `M${n(-foot)} 0C${n(-foot * 0.4)} 0 ${n(middle - waist)} ${n(base * 0.12)} ${n(middle - waist)} ${n(base / 2)}`,
    `C${n(middle - waist)} ${n(base * 0.88)} ${n(neck - shoulder * 0.4)} ${n(base)} ${n(Math.max(neck - shoulder, left + round))} ${n(base)}`,
    `L${n(left + round)} ${n(base)}A${n(round)} ${n(tall / 2)} 0 0 1 ${n(left + round)} ${n(top)}`,
    `L${n(right - round)} ${n(top)}A${n(round)} ${n(tall / 2)} 0 0 1 ${n(right - round)} ${n(base)}`,
    `L${n(Math.min(neck + shoulder, right - round))} ${n(base)}`,
    `C${n(neck + shoulder * 0.4)} ${n(base)} ${n(middle + waist)} ${n(base * 0.88)} ${n(middle + waist)} ${n(base / 2)}`,
    `C${n(middle + waist)} ${n(base * 0.12)} ${n(foot * 0.4)} 0 ${n(foot)} 0Z`,
  ].join('');
  return { path, centre: (top + base) / 2 };
}

function createDrop() {
  const root = document.createElement('div');
  root.className = 'orbis-link-drop';
  root.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  const label = document.createElement('span');
  svg.append(shape);
  root.append(svg, label);

  const out: Spring = { at: 0, speed: 0, to: 0 };
  const lean: Spring = { at: 0, speed: 0, to: 0 };
  let link: HTMLElement | undefined;
  let timer = 0;
  let frame = 0;
  let before = 0;
  let foot = 0;
  let width = 0;
  let mouse = 0;

  const draw = () => {
    if (!link?.isConnected) out.to = 0;
    const box = link?.isConnected ? link.getBoundingClientRect() : undefined;
    if (box) {
      const x = box.left + foot;
      const below = box.top < height + gap + margin;
      root.style.transform = `translate(${x}px, ${below ? box.bottom : box.top}px)`;
      root.dataset.below = String(below);
      const wanted = clamp((mouse - x) * 0.14, -9, 9);
      lean.to = clamp(wanted, margin + width / 2 - x, window.innerWidth - margin - width / 2 - x);
    }
    const { path, centre } = dropOutline(out.at, width, lean.at, out.speed);
    const below = root.dataset.below === 'true';
    shape.setAttribute('d', path);
    svg.style.transform = below ? 'scaleY(-1)' : '';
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
