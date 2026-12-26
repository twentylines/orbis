import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { pressOf } from './shell-parts';
import { useSearchRows } from './shell-search';

const user = vi.hoisted(() => ({ operator: true }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user }) }));
vi.mock('../workspace/page-names', () => {
  const places = [{ id: 'page:settings', title: 'Control Panel', icon: 'page.settings', orbis: 'Settings' }];
  return { usePlaceRows: () => places };
});

afterEach(() => {
  cleanup();
  user.operator = true;
});
const search = (known = true) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: () => new Promise(() => undefined) } } });
  if (known) client.setQueryData(getInstalledAppsOptions().queryKey, { installed: [] });
  return renderHook(() => useSearchRows(), {
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  }).result;
};
const titles = (result: ReturnType<typeof search>, words: string) => {
  act(() => result.current.type(words));
  return result.current.rows.map(({ title }) => title);
};

test('the search of every theme ends with the question to Orbis, which is all there is when nothing fits', () => {
  const result = search();
  expect(titles(result, 'control')).toEqual(['Control Panel', 'Ask Orbis: control']);
  expect(titles(result, 'app: why so slow?')).toEqual(['Ask Orbis: app: why so slow?']);
  const press = vi.fn(() => () => undefined);
  pressOf({ row: result.current.rows[0] }, { press });
  expect(press).toHaveBeenCalledWith({ action: 'open-assistant', target: 'app: why so slow?' });
  expect(titles(result, ' ')).toEqual([]);
});

test('Enter hands nothing over while the apps are still read, and an account that may not ask is not asked', () => {
  expect(titles(search(false), 'jelly')).toEqual([]);
  user.operator = false;
  expect(titles(search(), 'control')).toEqual(['Control Panel']);
});
