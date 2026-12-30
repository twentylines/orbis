import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { followStarts, followWindows } from './window-motion';

const box = (left: number, top: number, width: number, height: number) => ({ left, top, width, height }) as DOMRect;
const animate = vi.fn();
let stop: () => void;
const at = (element: HTMLElement, place: DOMRect) => {
  element.getBoundingClientRect = () => place;
  return element;
};
const add = (html: string, place: DOMRect) => {
  const host = document.createElement('div');
  host.innerHTML = html;
  const element = at(host.firstElementChild as HTMLElement, place);
  for (const title of element.querySelectorAll<HTMLElement>('[part="window.title"]')) at(title, box(place.left, place.top, place.width, 20));
  document.body.append(element);
  return element;
};
const windowOf = (id: string) => `<section part="window" data-window="${id}"><div part="window.title" id="t">Store</div></section>`;
const ghost = () => document.querySelector<HTMLElement>('[part="window.ghost"]');
const settled = () => new Promise((resolve) => setTimeout(resolve));
/** From where, to where and how long the outline flew. */
const flown = () =>
  animate.mock.calls.filter(([frames]) => 'left' in frames[0]).map(([[from, to], { duration }]) => [from.left, from.top, to.left, to.top, duration]);

beforeEach(() => {
  Element.prototype.animate = (...given) => {
    animate(...given);
    return { finished: new Promise(() => undefined), cancel: () => undefined } as unknown as Animation;
  };
  add('<button data-task="page:store">Store</button>', box(100, 700, 150, 22));
  stop = followWindows({ window: 'titlebar', ms: 200 });
});
afterEach(() => {
  stop();
  animate.mockReset();
  document.body.replaceChildren();
  delete document.documentElement.dataset.orbisMotion;
});

test('the title bar flies from what was pressed, to the taskbar and back', async () => {
  const icon = add('<button>Store</button>', box(10, 10, 32, 32));
  icon.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  const frame = add(windowOf('page:store'), box(200, 50, 600, 400));
  await settled();
  expect(flown()).toEqual([['10px', '10px', '200px', '50px', 200]]);
  expect(ghost()?.dataset.flight).toBe('opening');
  expect(ghost()?.textContent).toBe('Store');
  expect(ghost()?.querySelector('[id]')).toBeNull();
  frame.hidden = true;
  await settled();
  expect(flown()[1]).toEqual(['200px', '50px', '100px', '700px', 200]);
  expect(document.querySelectorAll('[part="window.ghost"]')).toHaveLength(1);
  frame.hidden = false;
  await settled();
  expect(flown()[2]).toEqual(['100px', '700px', '200px', '50px', 200]);
  at(frame.firstElementChild as HTMLElement, box(0, 0, 1280, 20));
  frame.dataset.maximised = 'true';
  await settled();
  expect(flown()[3]).toEqual(['200px', '50px', '0px', '0px', 200]);
  frame.remove();
  await settled();
  expect(ghost()).toBeNull();
});

test('a window that is pulled out of its full size follows the pointer and flies nowhere', async () => {
  const frame = add(windowOf('page:store'), box(0, 0, 1280, 20));
  frame.dataset.maximised = 'true';
  await settled();
  animate.mockReset();
  frame.dataset.dragging = 'true';
  delete frame.dataset.maximised;
  await settled();
  delete frame.dataset.dragging;
  at(frame.firstElementChild as HTMLElement, box(300, 200, 600, 20));
  await settled();
  expect(flown()).toEqual([]);
  frame.dataset.maximised = 'true';
  await settled();
  expect(flown()).toHaveLength(1);
});

test('nothing flies for a restored window, several at once, or somebody who asked for less motion', async () => {
  const [first, second] = [add(windowOf('page:store'), box(0, 0, 9, 9)), add(windowOf('page:apps'), box(0, 0, 9, 9))];
  await settled();
  for (const frame of [first, second]) frame.hidden = true;
  await settled();
  document.documentElement.dataset.orbisMotion = 'reduced';
  first.hidden = false;
  await settled();
  expect(flown()).toEqual([]);
});

test('the desktop waits until the page of an app has loaded, or its window is gone', async () => {
  const end = followStarts();
  const desktop = add('<div class="page-workspace"></div>', box(0, 0, 9, 9));
  const app = add('<dialog part="window" data-app-window="films"><iframe></iframe></dialog>', box(0, 0, 9, 9));
  await settled();
  expect(desktop.dataset.starting).toBe('true');
  app.querySelector('iframe')?.dispatchEvent(new Event('load'));
  expect(desktop.dataset.starting).toBeUndefined();
  const other = add('<dialog part="window" data-app-window="music"><iframe></iframe></dialog>', box(0, 0, 9, 9));
  await settled();
  expect(desktop.dataset.starting).toBe('true');
  other.remove();
  await settled();
  expect(desktop.dataset.starting).toBeUndefined();
  const refused = add('<dialog part="window" data-app-window="photos"></dialog>', box(0, 0, 9, 9));
  await settled();
  expect(desktop.dataset.starting).toBe('true');
  refused.innerHTML = '<section part="notice">Opens in a tab only</section>';
  await settled();
  expect(desktop.dataset.starting).toBeUndefined();
  end();
});
