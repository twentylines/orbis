import { beforeEach, expect, it, vi } from 'vitest';
import { Spring } from '../spring';
import { type CardPlace, drawCard, measureCard } from './ask-card';

const rect = (left: number, top: number, width: number, height: number) => new DOMRect(left, top, width, height);
let place: CardPlace;
let box: HTMLElement;
const edges = () => ['left', 'top', 'width', 'height'].map((name) => Number.parseFloat(box.style.getPropertyValue(name)));
const piece = (name: string) => box.querySelector<HTMLElement>(`[data-piece="${name}"]`)?.style as CSSStyleDeclaration;

beforeEach(() => {
  vi.stubGlobal('innerWidth', 1440);
  place = measureCard(rect(492, 36, 456, 40), rect(36, 24, 1368, 64), 12);
  box = document.createElement('div');
  box.innerHTML = ['glass', 'face', 'lens', 'title', 'body', 'foot'].map((name) => `<i data-piece="${name}"></i>`).join('');
});

it('starts exactly on the field and ends centred on the bar', () => {
  drawCard(box, place, 0, 0, { closing: false, same: true });
  expect(edges()).toEqual([492, 36, 456, 40]);
  expect(piece('face').opacity).toBe('1');
  expect(piece('glass').opacity).toBe('0');
  drawCard(box, place, 1, 300, { closing: false, same: true });
  expect(edges()).toEqual([342, 24, 756, 340]);
  expect(piece('face').opacity).toBe('0');
});

it('spans the bar on a phone', () => {
  vi.stubGlobal('innerWidth', 390);
  const small = measureCard(rect(224, 18, 44, 44), rect(10, 10, 370, 60), 12);
  drawCard(box, small, 1, 200, { closing: false, same: false });
  expect(edges()).toEqual([10, 10, 370, 244]);
});

it('never moves the box or its glass by a transform, which would tear the wallpaper in them off its place', () => {
  for (const open of [0, 0.3, 1, 1.05]) {
    drawCard(box, place, open, open * 300, { closing: false, same: false });
    for (const style of [box.style, piece('glass')]) expect([style.transform, style.scale, style.translate].filter(Boolean)).toEqual([]);
  }
});

it('keeps the rows in one place on the screen while the box grows round them', () => {
  for (const open of [0, 0.4, 0.8, 1, 1.04]) {
    drawCard(box, place, open, 200, { closing: false, same: false });
    expect(Number.parseFloat(box.style.left) + Number.parseFloat(piece('body').left)).toBeCloseTo(place.left, 1);
  }
});

it('grows and shrinks without a jump, also when it is turned round on its way', () => {
  const open = new Spring(0, 430, 29);
  const more = new Spring(0, 330, 26);
  const heights: number[] = [];
  const widths: number[] = [];
  const run = (frames: number, wanted: boolean) => {
    open.target = wanted ? 1 : 0;
    more.target = wanted ? 300 : 0;
    open.damping = wanted ? 29 : 37;
    for (let frame = 0; frame < frames; frame++) {
      open.step(1 / 60);
      more.step(1 / 60);
      drawCard(box, place, open.value, more.value, { closing: !wanted, same: false });
      const [, , width = 0, height = 0] = edges();
      widths.push(width);
      heights.push(height);
    }
  };
  run(7, true);
  run(5, false);
  run(60, true);
  run(60, false);
  const steps = (values: number[]) => Math.max(...values.slice(1).map((value, index) => Math.abs(value - (values[index] ?? value))));
  expect(steps(widths)).toBeLessThan(60);
  expect(steps(heights)).toBeLessThan(60);
  expect(Math.max(...widths)).toBeLessThan(756 * 1.03);
  expect(edges()).toEqual([492, 36, 456, 40]);
});
