import { spiralArm } from '@/components/orbis-logo/orbis-logo';

export type Point = [x: number, y: number, red: number, green: number, blue: number];
export type MarkPoint = [radius: number, angle: number, brightness: number, strength: number];
export type Chance = () => number;
export const fixedChance = (start = 11): Chance => {
  let seed = start;
  return () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
};

/** Paints what the setup shows, so that the dots know where they start. */
export function paintSetup(roots: HTMLElement[], tint: string) {
  const width = innerWidth;
  const height = innerHeight;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const brush = canvas.getContext('2d', { willReadFrequently: true });
  if (!brush) return null;
  const solid = (colour: string) => {
    const parts = (colour.match(/[\d.]+%?/g) ?? []).map(Number.parseFloat);
    return parts.length === 3 ? 1 : (parts[3] ?? 0);
  };
  const picture = (image: HTMLImageElement, x: number, y: number, w: number, h: number) => {
    if (!image.complete || !image.naturalWidth) return;
    const scale = Math.max(w / image.naturalWidth, h / image.naturalHeight);
    brush.save();
    brush.clip();
    brush.globalAlpha = 0.85;
    brush.drawImage(
      image,
      x + (w - image.naturalWidth * scale) / 2,
      y + (h - image.naturalHeight * scale) / 2,
      image.naturalWidth * scale,
      image.naturalHeight * scale,
    );
    brush.restore();
  };
  const drawing = (svg: SVGSVGElement) => {
    for (const shape of svg.querySelectorAll<SVGGeometryElement>('path, rect, circle, line')) {
      const place = shape.getScreenCTM();
      const style = getComputedStyle(shape);
      if (!place || Number(style.opacity) === 0) continue;
      const number = (name: string) => Number(shape.getAttribute(name)) || 0;
      const outline = new Path2D(shape instanceof SVGPathElement ? (shape.getAttribute('d') ?? '') : undefined);
      if (shape instanceof SVGCircleElement) outline.arc(number('cx'), number('cy'), number('r'), 0, 7);
      if (shape instanceof SVGRectElement) outline.roundRect(number('x'), number('y'), number('width'), number('height'), number('rx'));
      brush.save();
      brush.setTransform(place.a, place.b, place.c, place.d, place.e, place.f);
      const paint = (value: string) => (value.startsWith('url') ? '#fff' : value);
      if (style.fill !== 'none') {
        brush.fillStyle = paint(style.fill);
        brush.fill(outline);
      }
      if (style.stroke !== 'none') {
        brush.strokeStyle = paint(style.stroke);
        brush.lineWidth = Number.parseFloat(style.strokeWidth) || 1;
        brush.stroke(outline);
      }
      brush.restore();
    }
  };
  const write = (text: string, x: number, y: number, style: CSSStyleDeclaration) => {
    brush.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    if ('letterSpacing' in brush) brush.letterSpacing = style.letterSpacing === 'normal' ? '0px' : style.letterSpacing;
    brush.fillStyle = style.color;
    brush.globalAlpha = 1;
    brush.fillText(text, x, y + brush.measureText(text).fontBoundingBoxAscent);
  };
  const words = (node: Text, style: CSSStyleDeclaration) => {
    for (const word of node.data.matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      const { x, y } = range.getBoundingClientRect();
      write(word[0], x, y, style);
    }
  };
  const draw = (element: Element) => {
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || Number(style.opacity) < 0.05 || style.display === 'none') return;
    if (element instanceof SVGSVGElement) return drawing(element);
    const { x, y, width: w, height: h } = element.getBoundingClientRect();
    if (w >= 2 && h >= 2) {
      brush.beginPath();
      brush.roundRect(x, y, w, h, Math.min(Number.parseFloat(style.borderRadius) || 0, w / 2, h / 2));
      const strength = solid(style.backgroundColor);
      if (element instanceof HTMLImageElement) picture(element, x, y, w, h);
      else if (element.classList.contains('setup-card')) {
        brush.fillStyle = tint;
        brush.strokeStyle = tint;
        brush.lineWidth = 1.3;
        brush.globalAlpha = 0.045;
        brush.fill();
        brush.globalAlpha = 0.6;
        brush.stroke();
      } else if (strength > 0.03) {
        brush.globalAlpha = strength > 0.5 ? 0.3 : 0.09;
        brush.fillStyle = strength > 0.5 ? style.backgroundColor : tint;
        brush.fill();
      }
      brush.globalAlpha = 1;
    }
    if (element instanceof HTMLInputElement) {
      const text = element.type === 'password' ? '•'.repeat(element.value.length) : element.value;
      if (text) write(text, x, y + h / 2 - Number.parseFloat(style.fontSize) * 0.63, style);
    }
    for (const node of element.childNodes) {
      if (node instanceof Text) words(node, style);
      else if (node instanceof Element) draw(node);
    }
  };
  roots.forEach(draw);
  return brush.getImageData(0, 0, width, height);
}

/** Spreads the dots over the picture, more of them where it is brighter. */
export function scatter({ data, width, height }: ImageData, count: number, chance: Chance): Point[] {
  let sum = 0;
  for (let i = 3; i < data.length; i += 4) sum += data[i] ?? 0;
  const points: Point[] = [];
  if (sum) {
    const step = sum / count;
    let left = step * chance();
    for (let i = 3; i < data.length && points.length < count; i += 4) {
      left -= data[i] ?? 0;
      while (left < 0) {
        left += step * (0.1 + 1.8 * chance());
        const at = (i - 3) / 4;
        points.push([
          (at % width) + chance(),
          Math.floor(at / width) + chance(),
          (data[i - 3] ?? 0) / 255,
          (data[i - 2] ?? 0) / 255,
          (data[i - 1] ?? 0) / 255,
        ]);
      }
    }
  }
  const painted = points.length;
  while (points.length < count) points.push(points[Math.floor(chance() * painted)] ?? [chance() * width, chance() * height, 1, 1, 1]);
  points.length = count;
  return points;
}

/** The dots of the Orbis mark around its middle: a few in its core and its glow, the others along the three arms. */
export function markPoints(count: number, chance: Chance): MarkPoint[] {
  const arm = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  arm.setAttribute('d', spiralArm);
  const length = arm.getTotalLength();
  const line = Array.from({ length: 801 }, (_, index) => arm.getPointAtLength((length * index) / 800));
  const around = () => Math.sqrt(-2 * Math.log(chance() + 1e-9)) * Math.cos(6.2832 * chance());
  return Array.from({ length: count }, () => {
    const kind = chance();
    if (kind < 0.03) return [Math.abs(around()) * 0.045, chance() * 6.2832, 0.9, 0.8];
    if (kind < 0.24) return [0.1 + chance() ** 0.7 * 1.25, chance() * 6.2832, 0.55, 0.34];
    const at = chance() ** 0.92;
    const { x, y } = line[Math.floor(at * 800)] ?? { x: 32, y: 32 };
    const core = chance() < 0.6;
    const wide = (core ? 0.012 + 0.017 * at : 0.045 + 0.06 * at) * 32;
    const left = x - 32 + around() * wide;
    const top = y - 32 + around() * wide;
    const turn = Math.floor(chance() * 3) * 2.0944;
    return [Math.hypot(left, top) / 28, Math.atan2(top, left) + turn, core ? 1.05 - 0.35 * at : 0.6, core ? 0.92 : 0.46];
  });
}
