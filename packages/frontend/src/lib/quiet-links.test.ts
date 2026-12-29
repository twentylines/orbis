import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { dropOutline } from './link-drop';
import { otherSite, quietLinks, saysSite } from './quiet-links';

let stop: () => void;
const pointer = (type: string, node: Element, init: PointerEventInit = {}) =>
  node.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'mouse', ...init }));
const link = (id: string) => document.getElementById(id) as HTMLAnchorElement;

beforeEach(() => {
  document.body.innerHTML = `<a id="own" href="/apps"><span id="inner">Apps</span></a><a id="other" href="https://www.example.com/">Other</a>`;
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

test('a touch leaves links alone', () => {
  pointer('pointerover', link('own'), { pointerType: 'touch' });
  expect(link('own').hasAttribute('href')).toBe(true);
});

test('only links to another site name it', () => {
  expect(otherSite(link('own'))).toBeUndefined();
  expect(otherSite(link('other'))).toBe('example.com');
  link('other').href = `http://${window.location.hostname}:8123/`;
  expect(otherSite(link('other'))).toBeUndefined();
  link('other').href = 'mailto:someone@example.com';
  expect(otherSite(link('other'))).toBeUndefined();
});

test('a label that names the site is enough, and themes show no drop at all', () => {
  expect(saysSite(link('other'), 'example.com')).toBe(true);
  link('other').textContent = 'View release on GitHub';
  expect(saysSite(link('other'), 'github.com')).toBe(false);
  expect(saysSite(link('other'), 'example.com')).toBe(true);
  document.documentElement.dataset.orbisTheme = 'orbis-2000';
  expect(saysSite(link('other'), 'example.com')).toBe(false);
  delete document.documentElement.dataset.orbisTheme;
});

test('an app of another server is known by its name', () => {
  const tile = document.createElement('div');
  tile.dataset.app = 'cloudflared:store';
  link('other').replaceWith(tile);
  tile.innerHTML = '<a id="app" href="http://192.168.1.20:8080/">Cloudflared</a>';
  expect(saysSite(link('app'), '192.168.1.20')).toBe(false);
});

test('the drop never draws an impossible outline', () => {
  for (const out of [0, 0.05, 0.5, 1, 1.3])
    for (const lean of [-60, 0, 60]) {
      const { path, centre } = dropOutline(out, 90, lean, 12);
      expect(path).not.toMatch(/NaN|Infinity|A-/);
      expect(centre).toBeLessThanOrEqual(0);
    }
});
