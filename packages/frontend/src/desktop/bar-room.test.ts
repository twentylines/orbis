import { afterEach, expect, it } from 'vitest';
import { roomBetweenBars, themeBars } from './bar-room';

const bar = (box: [number, number, number, number], attributes: Record<string, string>) => {
  const element = document.createElement('div');
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.getBoundingClientRect = () => new DOMRect(...box);
  document.body.append(element);
  return element;
};
const [width, height] = [window.innerWidth, window.innerHeight];
afterEach(() => document.body.replaceChildren());

it('is the whole screen without bars, and what the bars of Orbis leave with them', () => {
  expect(roomBetweenBars()).toEqual({ left: 0, top: 0, right: width, bottom: height });
  bar([24, 24, width - 48, 64], { class: 'desktop-system-bar' });
  bar([0, height - 84, width, 60], { class: 'desktop-dock' });
  expect(roomBetweenBars()).toEqual({ left: 0, top: 88, right: width, bottom: height - 84 });
});

it('takes the bars of a theme at the edge where they stand', () => {
  const side = bar([10, 10, 200, height - 20], { 'data-theme-bar': 'dock' });
  bar([width - 90, 0, 90, height], { 'data-theme-bar': 'topbar' });
  expect(roomBetweenBars()).toEqual({ left: 210, top: 0, right: width - 90, bottom: height });
  expect(roomBetweenBars(side, themeBars).left).toBe(0);
});

it('leaves out what covers the whole screen or is not there', () => {
  bar([0, 0, width, height], { 'data-theme-bar': 'topbar' });
  bar([0, 0, 0, 0], { class: 'desktop-dock' });
  expect(roomBetweenBars()).toEqual({ left: 0, top: 0, right: width, bottom: height });
});
