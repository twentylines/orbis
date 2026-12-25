import { expect, it } from 'vitest';
import { outsideWindows, windowConditions } from './responsive-windows';

it('asks the window about sizes and the device about everything else', () => {
  expect(windowConditions('(min-width: 1100px) and (min-height: 640px)')).toEqual([
    { container: '(min-width: 1100px) and (min-height: 640px)', media: '' },
  ]);
  expect(windowConditions('(max-width: 760px), (pointer: coarse)')).toEqual([
    { container: '(max-width: 760px)', media: '' },
    { container: '', media: '(pointer: coarse)' },
  ]);
  expect(windowConditions('(width < 40rem) and (hover: hover)')).toEqual([{ container: '(width < 40rem)', media: '(hover: hover)' }]);
  expect(windowConditions('(prefers-reduced-motion: reduce)')).toBeNull();
});

it('keeps the original rule out of windows without changing its weight', () => {
  const outside = ':where(:not([data-page-frame] *))';
  expect(outsideWindows('.a .b, .c:is(.d, .e)::before')).toBe(`.a .b${outside}, .c:is(.d, .e)${outside}::before`);
});
