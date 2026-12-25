import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { renderHook, act } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { orderIcons, setIconOrder, useIconOrder } from './icon-order';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});
const rows: WidgetRow[] = [
  { title: 'beta 10', category: 'Media' },
  { title: 'Beta 2', category: 'Media' },
  { title: 'alpha', category: 'Tools' },
  { title: 'No type' },
];
const names = (order: Parameters<typeof orderIcons>[1]) => orderIcons(rows, order).map(({ title }) => title);

test('icons are ordered by name, by type and as they were pinned', () => {
  expect(names('name')).toEqual(['alpha', 'Beta 2', 'beta 10', 'No type']);
  expect(names('type')).toEqual(['No type', 'Beta 2', 'beta 10', 'alpha']);
  expect(names('default')).toEqual(rows.map(({ title }) => title));
});

test('the order is kept, and an unknown one is the default', () => {
  const { result } = renderHook(useIconOrder);
  act(() => setIconOrder('type'));
  expect(result.current).toBe('type');
  expect(localStorage.getItem('orbis-theme-icons-v1')).toBe('type');
  act(() => setIconOrder('size'));
  expect(result.current).toBe('default');
});

test('without storage the order lasts for the visit', () => {
  const { result } = renderHook(useIconOrder);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('full');
  });
  act(() => setIconOrder('name'));
  expect(result.current).toBe('name');
});
