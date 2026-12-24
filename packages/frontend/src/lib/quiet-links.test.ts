import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { quietLinks } from './quiet-links';

let stop: () => void;
const pointer = (type: string, node: Element, init: PointerEventInit = {}) =>
  node.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'mouse', ...init }));
const link = (id: string) => document.getElementById(id) as HTMLAnchorElement;

beforeEach(() => {
  document.body.innerHTML = `<a id="own" href="/apps"><span id="inner">Apps</span></a><a id="other" href="https://example.com/">Other</a>`;
  stop = quietLinks();
});
afterEach(() => stop());

test('a link within Orbis has no address while the mouse rests on it, and gets everything back', () => {
  const before = link('own').outerHTML;
  pointer('pointerover', document.getElementById('inner') as Element);
  expect(link('own').hasAttribute('href')).toBe(false);
  expect(link('own').getAttribute('role')).toBe('link');
  pointer('pointerout', link('own'), { relatedTarget: document.body });
  expect(link('own').outerHTML).toBe(before);
});

test.each([
  ['middle button', () => pointer('pointerdown', link('own'), { button: 1 })],
  ['context menu', () => link('own').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))],
  ['keyboard', () => link('own').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))],
])('the address is back before the %s uses it', (_name, act) => {
  pointer('pointerover', link('own'));
  act();
  expect(link('own').getAttribute('href')).toBe('/apps');
});

test('a click finds the address', () => {
  const seen = vi.fn();
  link('own').addEventListener('click', (event) => {
    event.preventDefault();
    seen(link('own').getAttribute('href'));
  });
  pointer('pointerover', link('own'));
  link('own').click();
  expect(seen).toHaveBeenCalledWith('/apps');
});

test('links to other sites and touches are left alone', () => {
  pointer('pointerover', link('other'));
  pointer('pointerover', link('own'), { pointerType: 'touch' });
  expect(link('other').hasAttribute('href') && link('own').hasAttribute('href')).toBe(true);
});
