import { afterEach, expect, test } from 'vitest';
import { swipeStaysInside } from './page-scroll';

afterEach(() => {
  document.body.replaceChildren();
});

const box = (parent: Element, css: string, content = 100, top = 0) => {
  const element = document.createElement('div');
  element.style.cssText = css;
  Object.defineProperties(element, {
    clientHeight: { value: 100 },
    scrollHeight: { value: content },
    clientWidth: { value: 100 },
    scrollWidth: { value: 100 },
  });
  element.scrollTop = top;
  parent.append(element);
  return element;
};
const pane = 'overflow-y: auto; overscroll-behavior-y: contain';

test('a swipe reaches the browser only through something that can scroll', () => {
  const long = box(document.body, pane, 400);
  expect(swipeStaysInside(box(long, ''), 0, -20)).toBe(true);
  expect(swipeStaysInside(box(long, ''), 0, 20)).toBe(true);
  expect(swipeStaysInside(box(long, ''), 20, 0)).toBe(false);

  const short = box(document.body, pane);
  expect(swipeStaysInside(box(short, ''), 0, -20)).toBe(false);
  expect(swipeStaysInside(document.body, 0, -20)).toBe(false);
});

test('an uncontained list stops at its own ends', () => {
  const list = box(document.body, 'overflow-y: auto', 400, 300);
  expect(swipeStaysInside(list, 0, 20)).toBe(true);
  expect(swipeStaysInside(list, 0, -20)).toBe(false);
});

test('fixed chrome does not borrow the pane around it', () => {
  const long = box(document.body, pane, 400);
  expect(swipeStaysInside(box(box(long, 'position: fixed'), ''), 0, -20)).toBe(false);
});
