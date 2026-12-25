import { expect, it, vi } from 'vitest';
import { followLink } from './themed-dashboard';

function click(html: string, options: MouseEventInit = {}) {
  document.body.innerHTML = html;
  const navigate = vi.fn(async () => undefined);
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...options });
  document.addEventListener('click', (heard) => followLink(heard, { navigate }), { once: true });
  document.body.querySelector('a')?.dispatchEvent(event);
  return { navigate, held: event.defaultPrevented };
}

it('keeps the windows when an ordinary link leads to an Orbis page', () => {
  const { navigate, held } = click('<a href="/settings?tab=logs">Logs</a>');
  expect(navigate).toHaveBeenCalledWith({ pathname: '/settings', search: '?tab=logs', hash: '' });
  expect(held).toBe(true);
});

it.each([
  ['<a href="/recovery/">Sentinel</a>', {}],
  ['<a href="/api/system/certificate">Certificate</a>', {}],
  ['<a href="https://example.com/settings">Elsewhere</a>', {}],
  ['<a href="/settings" target="_blank">New tab</a>', {}],
  ['<a href="/settings" download>File</a>', {}],
  ['<a href="#part">Part</a>', {}],
  ['<a href="/settings">With a key</a>', { ctrlKey: true }],
])('leaves %s to the browser', (html, options) => {
  expect(click(html, options)).toMatchObject({ held: false });
});
