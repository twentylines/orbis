import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { lookBroke } from '../active-look';
import { hasTrouble, watchTrouble } from './look-trouble';

const box = (name: string) => document.querySelector<HTMLElement>(name) as HTMLElement;
let hidden: Element | null;
let onTop: Element | null;
beforeEach(() => {
  document.body.innerHTML = `<div class="desktop-auth"><form>
    <label>Name <input name="username"></label><input name="password" type="password"><input type="checkbox"><button type="submit">Log in</button>
  </form></div><div id="veil"></div>`;
  hidden = null;
  onTop = null;
  Element.prototype.checkVisibility = function (this: Element) {
    return this !== hidden;
  };
  const elements = [...document.querySelectorAll('input, button')];
  for (const [index, element] of elements.entries()) element.getBoundingClientRect = () => new DOMRect(100, 100 + index * 50, 200, 30);
  document.elementFromPoint = (_x, y) => onTop ?? elements[Math.round((y - 115) / 50)] ?? null;
});
afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

test('a usable sign-in page has no trouble, and hidden, covered or lost fields are one', () => {
  expect(hasTrouble()).toBe(false);
  hidden = box('[name="password"]');
  expect(hasTrouble()).toBe(true);
  hidden = null;
  onTop = box('#veil');
  expect(hasTrouble()).toBe(true);
  onTop = null;
  box('button').getBoundingClientRect = () => new DOMRect(-900, 100, 80, 30);
  expect(hasTrouble()).toBe(true);
  box('button').getBoundingClientRect = () => new DOMRect(100, 250, 0, 0);
  expect(hasTrouble()).toBe(true);
});

test('a button that waits for the fields and the steps that are not shown are no trouble', () => {
  const [button, form] = [box('button'), box('form')];
  onTop = form;
  expect(hasTrouble()).toBe(true);
  button.setAttribute('disabled', '');
  box('[name="username"]').remove();
  box('[name="password"]').remove();
  expect(hasTrouble()).toBe(false);
  onTop = box('#veil');
  expect(hasTrouble()).toBe(true);
  onTop = null;
  form.setAttribute('inert', '');
  form.insertAdjacentHTML('afterend', '<div><button type="button">Back to sign in</button></div>');
  const back = box('div > button[type="button"]');
  back.getBoundingClientRect = () => new DOMRect(100, 100, 200, 30);
  onTop = back;
  expect(hasTrouble()).toBe(false);
  onTop = box('#veil');
  expect(hasTrouble()).toBe(true);
});

test('says nothing while Orbis starts, asks or works', () => {
  onTop = box('#veil');
  for (const other of ['<div class="orbis-startup-overlay"></div>', '<div role="dialog"></div>', '<dialog open></dialog>']) {
    document.body.insertAdjacentHTML('beforeend', other);
    expect(hasTrouble()).toBeUndefined();
    document.body.lastElementChild?.remove();
  }
  box('.desktop-auth').setAttribute('inert', '');
  expect(hasTrouble()).toBeUndefined();
});

test('a workspace without anything to press is trouble', () => {
  document.body.innerHTML = '<div class="desktop"><button>Settings</button><div id="veil"></div></div>';
  box('button').getBoundingClientRect = () => new DOMRect(100, 100, 80, 30);
  onTop = box('button');
  expect(hasTrouble()).toBe(false);
  onTop = box('#veil');
  expect(hasTrouble()).toBe(true);
});

test('tells of lasting trouble only, when it is over, and at once when a page of the look threw', () => {
  vi.useFakeTimers();
  const tell = vi.fn();
  let stop = watchTrouble(tell);
  onTop = box('#veil');
  vi.advanceTimersByTime(700);
  onTop = null;
  vi.advanceTimersByTime(3000);
  expect(tell).not.toHaveBeenCalled();
  onTop = box('#veil');
  vi.advanceTimersByTime(3000);
  expect(tell.mock.calls).toEqual([[true]]);
  onTop = null;
  vi.advanceTimersByTime(700);
  expect(tell.mock.calls).toEqual([[true], [false]]);
  stop();
  tell.mockClear();
  stop = watchTrouble(tell);
  window.dispatchEvent(new Event(lookBroke));
  vi.advanceTimersByTime(3000);
  expect(tell.mock.calls).toEqual([[true]]);
  stop();
});

test('a locked device has nothing to press, which is no trouble', () => {
  document.body.innerHTML = '<div class="desktop-auth"><div data-auth-stage="locked" data-active="true"><h2>This device is locked</h2></div></div>';
  expect(hasTrouble()).toBe(false);
});
