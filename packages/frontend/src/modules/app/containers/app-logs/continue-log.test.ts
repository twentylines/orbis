import { expect, it } from 'bun:test';
import { continueLog } from './continue-log';

it('keeps the identity of lines that were already shown', () => {
  const first = continueLog([], ['a', 'b', 'c']);
  expect(first.map(({ id }) => id)).toEqual([0, 1, 2]);
  expect(continueLog(first, ['b', 'c', 'd'])).toEqual([
    { id: 1, text: 'b' },
    { id: 2, text: 'c' },
    { id: 3, text: 'd' },
  ]);
  expect(continueLog(first, ['x', 'y']).map(({ id }) => id)).toEqual([3, 4]);
  expect(continueLog(first, [])).toEqual([]);
});
