import { expect, test } from 'bun:test';
import { placeAnchoredConfirmation } from './anchor-position';
test('Docker review stays pinned to its opening edge as storage arrives', () => {
  const rect = { top: 290, bottom: 330, left: 250, right: 320 };
  const bounds = { top: 0, left: 0, right: 920, bottom: 840 };
  const place = (height: number, side?: 'top' | 'bottom') =>
    placeAnchoredConfirmation(rect, { width: 360, height }, bounds, undefined, true, undefined, side);
  const first = place(290);
  expect(first.side).toBe('top');
  expect(place(420).side).toBe('bottom');
  expect(place(310, first.side)).toMatchObject({ side: 'top', top: 20 });
  // Without room above, it covers the button instead of cutting itself off.
  expect(place(420, first.side)).toMatchObject({ side: 'top', top: 8, maxHeight: 824 });
  expect(place(190, 'bottom')).toMatchObject({ side: 'bottom', top: 290 });
});
