import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { watchLongPress } from './long-press';
import { followDrag } from './pointer-drag';

const opened = vi.fn();
let stop: () => void;
const button = () => document.querySelector('button') as HTMLElement;
const touch = (type: string, { x = 20, y = 30, ...more }: { x?: number; y?: number; pointerType?: string } = {}) =>
  button().dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, pointerId: 7, pointerType: 'touch', clientX: x, clientY: y, ...more }),
  );
const letGo = () => {
  touch('pointerup');
  const end = new Event('touchend', { bubbles: true, cancelable: true });
  button().dispatchEvent(end);
  return end.defaultPrevented;
};
beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<button data-app="films:store">Films</button><p>Text</p>';
  Object.assign(button(), { hasPointerCapture: () => false, setPointerCapture: () => undefined });
  document.addEventListener('contextmenu', opened);
  stop = watchLongPress((target) => target.closest('[data-app]') !== null);
});
afterEach(() => {
  stop();
  document.removeEventListener('contextmenu', opened);
  opened.mockReset();
  vi.useRealTimers();
});

test('a finger that rests opens the menu where it is, and letting go presses nothing', () => {
  touch('pointerdown');
  touch('pointermove', { x: 24 });
  vi.advanceTimersByTime(499);
  expect(opened).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(opened.mock.calls[0]?.[0]).toMatchObject({ target: button(), clientX: 20, clientY: 30 });
  expect(letGo()).toBe(true);
  expect(opened).toHaveBeenCalledTimes(1);
});

test('a tap, a finger that scrolls, a mouse and a place without a menu open none', () => {
  touch('pointerdown');
  expect(letGo()).toBe(false);
  touch('pointerdown');
  touch('pointermove', { y: 45 });
  vi.advanceTimersByTime(600);
  letGo();
  touch('pointerdown', { pointerType: 'mouse' });
  vi.advanceTimersByTime(600);
  letGo();
  document.querySelector('p')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, pointerId: 7, pointerType: 'touch' }));
  vi.advanceTimersByTime(600);
  expect(opened).not.toHaveBeenCalled();
});

test('what a finger can carry away opens its menu only when it is let go', () => {
  const steps = { begin: vi.fn(() => true), move: vi.fn(), end: vi.fn() };
  const carry = () => {
    touch('pointerdown');
    followDrag(button(), { pointerId: 7, pointerType: 'touch', clientX: 20, clientY: 30 } as never, { hold: true, ...steps });
  };
  carry();
  vi.advanceTimersByTime(600);
  expect(opened).not.toHaveBeenCalled();
  expect(letGo()).toBe(true);
  expect(opened).toHaveBeenCalledTimes(1);
  carry();
  vi.advanceTimersByTime(600);
  touch('pointermove', { x: 90 });
  expect(steps.begin).toHaveBeenCalledTimes(1);
  letGo();
  expect(opened).toHaveBeenCalledTimes(1);
});
