import { describe, expect, test } from 'bun:test';
import { arrangeServers, centreOf } from './server-arrangement';

describe('server cards', () => {
  test('fill one tall row while up to four fit beside the side panel', () => {
    expect(arrangeServers(4, 780)).toMatchObject({ look: 'tall', scroll: false });
    expect(arrangeServers(5, 780)).toMatchObject({ look: 'tall', scroll: true });
    expect(arrangeServers(13, 780)).toMatchObject({ look: 'tall', scroll: true });
  });

  test('are a list on a phone, and a low row that moves when there are many', () => {
    expect(arrangeServers(4, 354)).toMatchObject({ look: 'list', scroll: false });
    expect(arrangeServers(13, 354)).toMatchObject({ look: 'low', scroll: true, narrow: true });
  });

  test('stay low in a popup', () => {
    expect(arrangeServers(3, 412, true)).toMatchObject({ look: 'low', scroll: false });
    expect(arrangeServers(4, 412, true)).toMatchObject({ look: 'low', scroll: true });
    expect(arrangeServers(4, 780, true)).toMatchObject({ look: 'low', scroll: false });
  });

  test('stand with the chosen one in the middle, but never before the start', () => {
    const row = { open: 400, closed: 90 };
    expect(centreOf(0, 700, row)).toBe(0);
    expect(centreOf(6, 700, row)).toBe(450);
  });
});
