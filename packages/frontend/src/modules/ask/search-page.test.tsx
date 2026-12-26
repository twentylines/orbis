import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commandSearchEvent } from '@/desktop/command-search-event';
import { PageFrameContext } from '@/desktop/page-frame';
import { PageArrangementsContext } from '@/desktop/page-modules';
import { setLook, type ThemeOfLook } from '@/modules/themes/active-look';
import { createPageArrangement } from '@/modules/themes/templates/page-arrangement';
import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import type { AskRow } from './ask-row';
import SearchPage, { placeOfRow } from './search-page';

const world = vi.hoisted(() => ({
  rows: [] as unknown[],
  text: '',
  ran: [] as number[],
  asked: [] as string[],
  now: [] as (boolean | undefined)[],
  pending: false,
  couldAsk: false,
  doing: undefined as unknown,
  yes: 0,
}));
vi.mock('./use-ask', async () => {
  const { useState } = await import('react');
  return {
    useAsk: () => {
      const [text, write] = useState('');
      return {
        text,
        write,
        rows: text ? world.rows : [],
        run: (at: number) => world.ran.push(at),
        empty: 'Nothing found',
        doing: world.doing,
        pending: world.pending,
        couldAsk: world.couldAsk,
        yes: () => world.yes++,
        no: () => undefined,
      };
    },
  };
});
vi.mock('../assistant/assistant-access', () => ({
  openAssistant: (question = '', { now }: { now?: boolean } = {}) => {
    world.asked.push(question);
    world.now.push(now);
  },
}));
vi.mock('@/modules/app/components/dialogs/uninstall-dialog/uninstall-dialog', () => ({ UninstallDialog: () => null }));
vi.mock('@/modules/app/components/dialogs/confirm-dialog', () => ({
  ConfirmDialog: ({ isOpen, title, submitLabel, onConfirm }: { isOpen: boolean; title: ReactNode; submitLabel: string; onConfirm: () => void }) =>
    isOpen ? (
      <dialog open aria-label={String(title)}>
        <button type="button" onClick={onConfirm}>
          {submitLabel}
        </button>
      </dialog>
    ) : null,
}));
vi.mock('@/modules/themes/templates/theme-scope', () => ({
  useThemeScope: (_: unknown, { values }: { values: Record<string, unknown> }) => ({
    types: { values: { 'search.text': 'text', 'search.count': 'number' }, lists: {} },
    values: Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)),
    lists: {},
  }),
}));
vi.mock('@/modules/themes/templates/page-readings', () => ({
  liveNames: new Set(),
  usePageReadings: () => ({ values: {}, lists: {}, readings: 0 }),
}));
vi.mock('@/modules/widgets/template-actions', () => ({
  pageAddress: (name: string) => `/${name}`,
  useTemplateActions: () => ({ press: () => undefined, able: () => false, question: null }),
}));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { appearance: { timeFormat: '24h' } } }) }));

const page: AskRow = { id: '/settings', label: 'Settings', detail: 'Page', icon: null, act: { kind: 'go', path: '/settings' } };
const ask: AskRow = { id: 'ask', label: 'Ask', icon: null, act: { kind: 'ask' } };
const open = (at = '/search', template?: string) => {
  const router = createMemoryRouter(
    [
      { path: '/search', element: <SearchPage /> },
      { path: '*', element: <p>Elsewhere</p> },
    ],
    { initialEntries: [at] },
  );
  const { nodes } = checkTemplate(template ?? '', 'page.search');
  render(
    <PageArrangementsContext.Provider value={template ? { search: createPageArrangement('search', nodes, () => undefined) } : {}}>
      <PageFrameContext.Provider value={{ wide: true, categories: 'windows', inUse: () => true }}>
        <RouterProvider router={router} />
      </PageFrameContext.Provider>
    </PageArrangementsContext.Provider>,
  );
  return router;
};
const field = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Search apps, pages and settings' });
const names = () => screen.queryAllByRole('option').map((row) => row.querySelector('[part="list.item.label"]')?.textContent);

beforeEach(() => {
  Object.assign(world, { rows: [page, ask], ran: [], asked: [], now: [], pending: false, couldAsk: false, doing: undefined, yes: 0 });
  setLook({
    id: 'hills',
    windows: true,
    categories: 'windows',
    theme: { windows: { settings: { title: 'Control Panel' }, home: { title: 'My Server' } } } as unknown as ThemeOfLook,
  });
});
afterEach(() => {
  cleanup();
  act(() => setLook(null));
});

it('calls pages as the theme does, and finds them by both words', async () => {
  open();
  await userEvent.type(field(), 'settings');
  expect(names()).toEqual(['Control Panel', 'Ask Orbis: settings']);
  await userEvent.clear(field());
  await userEvent.type(field(), 'my serv');
  expect(names()[0]).toBe('My Server');
});

it('does the marked result, and hands a question to the assistant instead of asking here', async () => {
  open();
  await userEvent.type(field(), 'settings{Enter}{ArrowDown}{Enter}');
  expect(world.ran).toEqual([0]);
  expect(world.asked).toEqual(['settings']);
  expect(world.now).toEqual([true]);
});

it('asks Orbis with Enter when nothing fits, and not while something may still fit', async () => {
  world.rows = [ask];
  world.pending = true;
  open();
  await userEvent.type(field(), 'why is it slow{Enter}');
  expect(names()).toEqual(['Ask Orbis: why is it slow']);
  expect(world.asked).toEqual([]);
  world.pending = false;
  await userEvent.type(field(), '?{Enter}');
  expect(world.asked).toEqual(['why is it slow?']);
});

it('puts a question before a page only the theme calls so', async () => {
  world.rows = [ask, page];
  open();
  await userEvent.type(field(), 'my serv');
  expect(names()).toEqual(['Ask Orbis: my serv', 'My Server', 'Control Panel']);
});

it('offers the way to an AI tool while there is none', async () => {
  world.rows = [page];
  world.couldAsk = true;
  open();
  expect(names()).toEqual([]);
  await userEvent.type(field(), 'help{ArrowUp}{Enter}');
  expect(screen.getByText('Set up an AI tool first')).toBeTruthy();
  expect(world.asked).toEqual(['help']);
});

it('goes on with its words after a reload, and takes the line again when somebody searches', async () => {
  const router = open('/search?for=backup');
  await waitFor(() => expect(field().value).toBe('backup'));
  await userEvent.type(field(), 's');
  await waitFor(() => expect(router.state.location.search).toBe('?for=backups'));
  field().blur();
  act(() => void window.dispatchEvent(new CustomEvent(commandSearchEvent)));
  expect(document.activeElement).toBe(field());
});

it('asks before a command', async () => {
  world.doing = { stage: 'asking', label: 'Restart Jellyfin?', detail: 'Briefly unavailable.', yes: 'Restart' };
  open();
  await userEvent.click(screen.getByRole('button', { name: 'Restart' }));
  expect(world.yes).toBe(1);
});

it('a theme places the line and the results and knows how many there are', async () => {
  open('/search', '<module name="search.question"/><p class="count">{search.count} found</p><module name="search.results"/>');
  await userEvent.type(field(), 'settings');
  expect(screen.getByText('2 found')).toBeTruthy();
  expect(names()).toHaveLength(2);
});

it('knows the page a row is about', () => {
  expect(placeOfRow({ id: '/settings?tab=security', act: { kind: 'go', path: '/settings?tab=security' } })).toBe('settings.security');
  expect(placeOfRow(page)).toBe('settings');
  expect(placeOfRow({ id: 'store:jellyfin', act: { kind: 'go', path: '/app-store/a/jellyfin' } })).toBeUndefined();
  expect(placeOfRow(ask)).toBeUndefined();
});
