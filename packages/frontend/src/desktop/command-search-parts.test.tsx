import { cleanup, fireEvent, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { part, parts, shows } from '@/tests/theme-parts';
import { CommandSearchDialog } from './command-search-dialog';

vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: true }, userSettings: { advancedSettings: true } }) }));
vi.mock('@/desktop/preferences', async (load) => {
  const module = await load<typeof import('@/desktop/preferences')>();
  const display = () => ({ preferences: module.defaultDesktopPreferences, resolvedMode: 'dark', update: () => undefined });
  return { ...module, useDesktopDisplay: display, useDesktopPreferences: display };
});
vi.mock('@/modules/settings/hooks/use-setting-toggles', () => ({ useSettingToggles: () => ({}) }));
vi.mock('./command-search-setting-choices', () => ({ SearchSettingChoices: () => null }));

beforeAll(() => {
  vi.stubGlobal('CSS', { supports: () => false });
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', () => Promise.reject(new Error('Tests are offline.')));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(cleanup);

it('search.field with the entries it finds', () => {
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <CommandSearchDialog initialOpen />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(view.container.contains(part('search.field'))).toBe(false);
  fireEvent.change(part('search.field'), { target: { value: 'updates' } });
  const entry = part('list.item', part('list', part('section')));
  expect(part('list.item.icon', entry)).toBeTruthy();
  expect(part('list.item.label', entry).textContent).toContain('Updates');
  expect(part('list.item.detail', entry).textContent).toBeTruthy();
  expect(
    parts('button')
      .filter((button) => shows(button, 'selected'))
      .map((button) => button.textContent),
  ).toEqual(['All']);
});
