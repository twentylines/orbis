import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { askToKeep, freeHeight, hideWayBack, placedControlWorks, showWayBack } from './way-back';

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

test('only a control a person can see and press replaces it', () => {
  document.body.innerHTML = '<div id="around"><button data-action="orbis-look">Look</button></div>';
  const control = document.querySelector('button') as HTMLElement;
  const around = document.getElementById('around') as HTMLElement;
  let size = 40;
  let hit: Element = control;
  control.getBoundingClientRect = () => ({ left: 0, top: 0, width: size, height: size }) as DOMRect;
  document.elementFromPoint = () => hit;
  expect(placedControlWorks()).toBe(true);
  hit = document.body;
  expect(placedControlWorks()).toBe(false);
  hit = control;
  size = 2;
  expect(placedControlWorks()).toBe(false);
  size = 40;
  around.style.opacity = '0.1';
  expect(placedControlWorks()).toBe(false);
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
