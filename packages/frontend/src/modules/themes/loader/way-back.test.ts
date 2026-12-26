import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { hideWayBack, showPreview, showWayBack } from './way-back';

let shadow: ShadowRoot;
beforeEach(() => {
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

test('offers the look of Orbis from a tree no style of the page reaches, and can be put away', () => {
  const toOrbis = vi.fn();
  showWayBack({ name: 'Hills', toOrbis, sentinel: false }, true);
  expect(document.querySelector('[data-orbis-way-back]')?.shadowRoot).toBeNull();
  expect(shadow.textContent).toContain('This look is Hills.');
  expect(shadow.querySelector('a')).toBeNull();
  expect(shadow.activeElement?.textContent).toBe('Use the Orbis look');
  press('Change the look');
  expect(shadow.querySelector<HTMLElement>('.panel')?.hidden).toBe(true);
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

test('a preview only goes back', () => {
  const back = vi.fn();
  showPreview('Hills', back);
  expect(shadow.textContent).toContain('This is a preview of Hills.');
  expect(shadow.querySelectorAll('button')).toHaveLength(1);
  press('Go back');
  expect(back).toHaveBeenCalledOnce();
});
