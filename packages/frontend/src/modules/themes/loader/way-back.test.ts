import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { askToKeep, freeHeight, hideWayBack, showWayBack } from './way-back';

let shadow: ShadowRoot;
beforeEach(() => {
  document.elementsFromPoint = () => [];
  vi.useFakeTimers();
  const attach = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
    shadow = attach.call(this, init);
    return shadow;
  });
});
afterEach(() => {
  hideWayBack();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const press = (name: string) =>
  Array.from(shadow.querySelectorAll('button'))
    .find((button) => (button.getAttribute('aria-label') ?? button.textContent) === name)
    ?.click();

test('offers the look of Orbis from a tree no style of the page reaches', () => {
  const toOrbis = vi.fn();
  showWayBack({ name: 'Hills', toOrbis, sentinel: false });
  const host = document.querySelector('[data-orbis-way-back]');
  expect(host?.shadowRoot).toBeNull();
  expect(shadow.textContent).toContain('This look is Hills.');
  expect(shadow.querySelector('a')).toBeNull();
  press('Change the look');
  press('Use the Orbis look');
  expect(toOrbis).toHaveBeenCalledOnce();
});

test('comes back when something takes it out of the page', () => {
  showWayBack({ name: 'Hills', toOrbis: () => undefined, sentinel: true });
  document.body.replaceChildren();
  vi.advanceTimersByTime(2000);
  expect(document.querySelectorAll('[data-orbis-way-back]')).toHaveLength(1);
  expect(shadow.querySelector('a')?.getAttribute('href')).toBe('/recovery/');
});

test('stays whatever a theme places, because a theme decides what its own control looks like', () => {
  document.body.innerHTML = '<button data-action="orbis-look">Look</button>';
  document.elementFromPoint = () => document.querySelector('button');
  showWayBack({ name: 'Hills', toOrbis: () => undefined, sentinel: true });
  vi.advanceTimersByTime(4000);
  expect(shadow.querySelector<HTMLElement>('.handle')?.hidden).toBe(false);
});

test('a question nobody answers brings the look before back, but not while somebody has unsaved work', async () => {
  let writing = true;
  const answer = vi.fn();
  void askToKeep({ name: 'Hills', seconds: 20, waits: () => writing, signal: new AbortController().signal }).then(answer);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(answer).not.toHaveBeenCalled();
  writing = false;
  await vi.advanceTimersByTimeAsync(19_000);
  expect(shadow.textContent).toContain('in 1 seconds');
  await vi.advanceTimersByTimeAsync(1000);
  expect(answer).toHaveBeenCalledWith(false);
  expect(document.querySelector('[data-orbis-way-back]')).toBeNull();
});

test('stands above the controls at the edge, and stays put where everything is one', () => {
  const button = document.createElement('button');
  const page = document.createElement('main');
  const at = (free: number) => ({ elementsFromPoint: (_x: number, y: number) => [window.innerHeight - y < free ? button : page] });
  expect(freeHeight(at(0))).toBe(0);
  expect(freeHeight(at(50))).toBe(44);
  expect(freeHeight(at(10_000))).toBe(0);
});

test('only a small mark is left when the theme has its own button for it', () => {
  showWayBack({ name: 'Hills', mark: true, toOrbis: () => undefined, sentinel: true });
  expect(shadow.querySelector('.handle.mark')).toBeTruthy();
  press('Change the look');
  expect(shadow.querySelector('a')?.getAttribute('href')).toBe('/recovery/');
});

test('moves off a bar that appears later', () => {
  document.elementsFromPoint = (_x, y) => (y > window.innerHeight - 40 ? [...document.querySelectorAll('[part="taskbar"]')] : []);
  showWayBack({ name: 'Hills', toOrbis: () => undefined, sentinel: true });
  vi.advanceTimersByTime(300);
  const box = shadow.querySelector<HTMLElement>('.box');
  expect(box?.style.translate).toBe('0px');
  const bar = document.createElement('div');
  bar.setAttribute('part', 'taskbar');
  Object.defineProperty(bar, 'offsetHeight', { value: 40 });
  document.body.append(bar);
  vi.advanceTimersByTime(2000);
  expect(box?.style.translate).toBe('0px -44px');
});
