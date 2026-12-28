import { describe, expect, test } from 'bun:test';
import { arrangeServers } from './server-arrangement';

describe('server cards', () => {
  test('keep every server of the largest group, in even rows', () => {
    for (const width of [280, 354, 480, 560, 720, 780, 1100])
      for (let count = 2; count <= 13; count += 1) {
        const { rows } = arrangeServers(count, width);
        expect(rows.reduce((sum, cards) => sum + cards, 0)).toBe(count);
        expect(Math.max(...rows) - Math.min(...rows)).toBeLessThanOrEqual(1);
      }
  });

  test('stand in one tall row while the closed cards stay wide enough', () => {
    expect(arrangeServers(4, 780)).toEqual({ look: 'tall', rows: [4] });
    expect(arrangeServers(8, 780)).toEqual({ look: 'rows', rows: [4, 4] });
    expect(arrangeServers(13, 780)).toEqual({ look: 'rows', rows: [5, 4, 4] });
  });

  test('are a list on a phone, and rows of three when there are many', () => {
    expect(arrangeServers(4, 354)).toEqual({ look: 'list', rows: [4] });
    expect(arrangeServers(13, 354).rows).toEqual([3, 3, 3, 2, 2]);
  });

  test('stay low in a popup', () => {
    expect(arrangeServers(3, 412, true)).toEqual({ look: 'rows', rows: [3] });
    expect(arrangeServers(4, 412, true)).toEqual({ look: 'rows', rows: [2, 2] });
    expect(arrangeServers(4, 780, true).look).toBe('rows');
  });
});
