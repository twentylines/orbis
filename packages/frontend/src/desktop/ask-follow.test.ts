import { expect, it } from 'vitest';
import { Follow } from './ask-follow';

it('lets go with the first small step back, however near the end it still is', () => {
  const follow = new Follow();
  follow.put(400);
  follow.on = false;
  for (const [step, top] of [399, 398, 396].entries()) {
    follow.scrolled(top, 400 - top, step * 8);
    expect(follow.on).toBe(false);
  }
  follow.scrolled(390, 10, 40);
  follow.scrolled(398, 2, 48);
  expect(follow.on).toBe(true);
});

it('is held as long as the momentum of a trackpad runs, also while more is written below', () => {
  const follow = new Follow();
  follow.put(100);
  for (let step = 1; step <= 60; step++) {
    const now = step * 16;
    expect(follow.scrolled(100 + step * 3, 40, now)).toBe(true);
    expect(follow.isHeld(now + 100)).toBe(true);
  }
  expect(follow.on).toBe(true);
  expect(follow.isHeld(60 * 16 + 141)).toBe(false);
});

it('does not take its own scrolling, or a shorter end, for a person', () => {
  const follow = new Follow();
  follow.put(300);
  expect(follow.scrolled(300, 0, 0)).toBe(false);
  expect(follow.scrolled(250, 0, 0)).toBe(false);
  expect(follow.isHeld(1)).toBe(false);
  expect(follow.on).toBe(true);
});

it('glides to a shorter end when a row goes away under somebody who scrolls', () => {
  const follow = new Follow();
  follow.put(300);
  follow.scrolled(340, 0, 10);
  expect(follow.isCut(340)).toBe(false);
  follow.scrolled(308, 0, 20);
  expect(follow.isCut(308)).toBe(true);
  expect(follow.top).toBe(340);
  expect(follow.isHeld(21)).toBe(false);
});

it('stands still under a pointer on a button, until the button is gone or took the press', () => {
  const follow = new Follow();
  const button = document.body.appendChild(document.createElement('button'));
  follow.aim(button);
  expect(follow.isHeld(0)).toBe(true);
  button.disabled = true;
  expect(follow.isHeld(0)).toBe(false);
  button.disabled = false;
  button.remove();
  expect(follow.isHeld(0)).toBe(false);
});
