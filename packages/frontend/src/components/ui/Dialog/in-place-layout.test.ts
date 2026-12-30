import { afterEach, expect, it, vi } from 'vitest';
import { cornerWhile, giveWay, lineBesides, placeBesides, placeInMenu, shareRow } from './in-place-layout';

const room = { left: 8, top: 60, right: 1272, bottom: 700 };
const place = (node: Element, left: number, top: number, width: number, height: number) =>
  vi.spyOn(node, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, top, width, height));

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it('gives the asking button most of a pair, and keeps the other one readable', () => {
  expect(shareRow(251, [251], 0, 8, 190)).toEqual({ width: 502 * 0.62, others: [expect.closeTo(502 * 0.38)], alone: false });
  expect(shareRow(136, [136], 0, 8, 197)).toEqual({ width: 197, others: [75], alone: false });
});

it('takes free room before it makes a neighbour narrower, and never makes a small one smaller', () => {
  expect(shareRow(90, [44, 200], 300, 8, 230)).toEqual({ width: 230, others: [44, 200], alone: false });
  expect(shareRow(200, [44, 200], 0, 8, 300)).toEqual({ width: 300, others: [44, 100], alone: false });
});

it('stands alone in a row that is too narrow for both, and gives up when even that is too little', () => {
  expect(shareRow(100, [100], 0, 8, 200)).toMatchObject({ others: [0], alone: true, width: 208 });
  expect(shareRow(100, [100], 0, 8, 240)).toBeUndefined();
});

it('gives every style of the row back', () => {
  document.body.innerHTML = '<div style="display: flex"><button style="width: 40%">Open</button><button>Stop</button></div>';
  const [open, stop] = [...document.querySelectorAll('button')] as [HTMLButtonElement, HTMLButtonElement];
  place(open, 0, 100, 150, 44);
  place(stop, 158, 100, 150, 44);
  const way = giveWay(stop, 200);
  way?.apply(1);
  expect([open.style.width, stop.style.width]).toEqual(['100px', '200px']);
  way?.release();
  expect([open.getAttribute('style'), stop.getAttribute('style')]).toEqual(['width: 40%;', expect.toBeOneOf([null, ''])]);
});

it('leaves a row alone that holds more than buttons', () => {
  document.body.innerHTML = '<div style="display: flex"><p>Harbor</p><button>Restart</button></div>';
  const button = document.querySelector('button') as HTMLButtonElement;
  place(document.querySelector('p') as Element, 0, 100, 150, 44);
  place(button, 158, 100, 90, 44);
  expect(giveWay(button, 200)).toBeUndefined();
});

it('grows away from the side the button stands on, on the line of the button', () => {
  expect(lineBesides({ left: 1100, top: 200, width: 90, height: 32 }, 230, 40, room)).toEqual({ left: 960, top: 196, width: 230, height: 40 });
  expect(lineBesides({ left: 100, top: 200, width: 90, height: 40 }, 230, 40, room)).toMatchObject({ left: 100, top: 200 });
  expect(lineBesides({ left: 100, top: 200, width: 90, height: 40 }, 2000, 40, room)).toBeUndefined();
});

it('opens down from the button, and up from it when there is no room below', () => {
  const size = { width: 308, height: 200 };
  expect(placeBesides({ left: 100, top: 200, width: 90, height: 40 }, size, room)).toMatchObject({ left: 100, top: 200 });
  expect(placeBesides({ left: 1100, top: 620, width: 90, height: 40 }, size, room)).toMatchObject({ left: 882, top: 460 });
});

function menu(entries: string[], pressed: string, height: number) {
  document.body.innerHTML = `<div role="menu" data-align="end">${entries.map((name) => `<div role="menuitem">${name}</div>`).join('')}</div>`;
  const all = document.querySelector('[role="menu"]') as HTMLElement;
  place(all, 900, 300, 211, height);
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  items.forEach((item, index) => void place(item, 905, 305 + index * 40, 201, 40));
  return { all, item: items.find(({ textContent }) => textContent === pressed) as HTMLElement };
}

it('widens the menu on its free side when an entry asks on one line', () => {
  const { all, item } = menu(['Settings', 'Restart', 'Remove'], 'Restart', 130);
  const plan = placeInMenu(all, item, room, 236, () => 0);
  expect(plan).toMatchObject({ shape: 'line', isWhole: false });
  plan.way?.apply(1);
  expect([all.style.width, all.style.marginLeft]).toEqual(['246px', '-35px']);
  plan.way?.apply(-0.1);
  expect(all.style.width).toBe('211px');
  plan.way?.release();
  expect(all.getAttribute('style') ?? '').toBe('');
});

it('opens a longer question over the entries above it, and leaves the others', () => {
  const { all, item } = menu(['Settings', 'Restart', 'Update', 'Sync', 'Reset', 'Remove'], 'Remove', 250);
  const plan = placeInMenu(all, item, room, undefined, () => 130);
  expect(plan).toMatchObject({ shape: 'tall', isWhole: false, end: { top: 415, height: 130 } });
  expect(plan.covers.map(({ textContent }) => textContent)).toEqual(['Update', 'Sync', 'Reset']);
});

it('takes the place of a menu that is too small for its question', () => {
  const { all, item } = menu(['Download', 'Delete'], 'Delete', 90);
  expect(placeInMenu(all, item, room, undefined, () => 200)).toMatchObject({ isWhole: true, end: { top: 300, height: 200, left: 837, width: 274 } });
});

it('gives a round control the corners of a question while it grows', () => {
  const round = { left: 0, top: 0, width: 44, height: 44 };
  for (const own of ['50%', '999px']) expect([0, 0.5, 1, 1.1].map((at) => cornerWhile(own, round, at))).toEqual([22, 17, 12, 12]);
  expect([0, 1].map((at) => cornerWhile('10px', round, at))).toEqual([10, 10]);
});
