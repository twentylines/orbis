import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DesktopPreferences } from '@/desktop/preferences';
import type { HomeDraft } from '../home-content';
import { HomeEditor } from './home-editor';

const page = vi.hoisted(() => ({ commit: vi.fn(), update: vi.fn() }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, username: 'Alex', operator: true }, userSettings: {} }) }));
vi.mock('@/desktop/preferences', async (original) => {
  const real = await original<typeof import('@/desktop/preferences')>();
  return { ...real, useDesktopPreferences: () => ({ preferences: real.defaultDesktopPreferences, ...page }) };
});

const { defaultDesktopPreferences } = await import('@/desktop/preferences');
const { workspace } = defaultDesktopPreferences;
const places = { widgets: [{ key: 'clock0001', widget: 'clock', size: 'small' as const }], order: ['applications', 'storage', 'w:clock0001'] };
const start: HomeDraft = {
  workspace: { ...workspace, hidden: ['activity', 'attention'] },
  widgets: places.widgets,
  tiles: [
    { id: 'applications', x: 0, y: 0 },
    { id: 'storage', x: 0, y: 500 },
    { id: 'w:clock0001', x: 2, y: 500 },
  ],
  toolbar: undefined,
};
const saved = { workspace: start.workspace, places };
let server: { places: typeof places; preferences: DesktopPreferences };
let sent: { body: typeof places; match: string | null }[];
let ended: boolean;
let arrangement: string;
let answer: (() => Promise<Response>) | undefined;
const cards = { applications: null, activity: null, storage: null, attention: null };
const installed = Array.from({ length: 10 }, (_, at) => ({ urn: `app${at}:store`, name: `App ${at}` }));
const placed = [{ key: 'clock0001', widget: 'clock', size: 'small' as const, name: 'Clock', sizes: ['small', 'medium', 'large'] as const }];

function Home() {
  const grid = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState(start);
  const [active, setActive] = useState(true);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return (
    <div className="desktop">
      <button type="button" ref={opener}>
        Edit Home
      </button>
      <div ref={grid} style={{ width: 1000, rowGap: 10 }}>
        {draft.tiles.map(({ id }) => (
          <div key={id} data-home-tile={id}>
            <div className="workspace-widget-content">
              {id === 'applications' ? (
                <div className="workspace-app-list">
                  {draft.workspace.pinnedApps.map((urn) => (
                    <div key={urn} className="workspace-app-entry" data-app={urn} />
                  ))}
                  <div className="workspace-app-entry workspace-app-add" />
                </div>
              ) : null}
            </div>
          </div>
        ))}
      </div>
      {ready && (
        <HomeEditor
          grid={grid}
          opener={opener}
          view="middle"
          columns={4}
          userId={1}
          active={active}
          start={start}
          saved={saved}
          draft={draft}
          begin={undefined}
          cards={cards}
          placed={placed.filter(({ key }) => draft.widgets.some((widget) => widget.key === key))}
          apps={{ choices: installed, missing: [], ready: true, failed: false }}
          problem={undefined}
          onDraft={setDraft}
          onEnd={() => {
            ended = true;
            setActive(false);
          }}
          onGone={() => undefined}
        />
      )}
    </div>
  );
}
const tile = (name: string) => screen.queryByRole('button', { name: new RegExp(`^${name}`) });
const button = (name: string) => screen.getByRole('button', { name });
const press = (element: Element | null, key: string) => fireEvent.keyDown(element as Element, { key });
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Home />
    </QueryClientProvider>,
  );

beforeEach(() => {
  document.documentElement.dataset.orbisMotion = 'reduced';
  localStorage.clear();
  ended = false;
  arrangement = 'first';
  answer = undefined;
  sent = [];
  server = { places, preferences: { ...defaultDesktopPreferences, workspace: start.workspace } };
  page.commit.mockReset().mockResolvedValue(undefined);
  page.update.mockReset();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (init?.method === 'PUT') {
      if (answer) return answer();
      sent.push({ body: JSON.parse(String(init.body)), match: new Headers(init.headers).get('if-match') });
      return Response.json({ revision: 'two' });
    }
    if (url.endsWith('/places')) return Response.json({ places: { home: server.places }, revisions: { home: 'one' } });
    if (url.endsWith('/desktop-preferences')) return Response.json(server.preferences, { headers: { 'X-Orbis-Workspace-Revision': arrangement } });
    return url.endsWith('/widgets') ? Response.json({ widgets: [], manage: true }) : Response.json({ message: 'Not here.' }, { status: 404 });
  });
});
afterEach(() => {
  onlineManager.setOnline(true);
  cleanup();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.orbisMotion;
});

test('every step can be taken back, and Cancel asks only when something would be lost', async () => {
  open();
  press(tile('Clock'), '+');
  expect(tile('Clock, Medium')).toBeTruthy();
  press(tile('Recent operations'), 'Delete');
  expect(tile('Recent operations')).toBeNull();
  fireEvent.click(button('Undo'));
  expect(tile('Recent operations')).toBeTruthy();
  expect(tile('Clock, Medium')).toBeTruthy();
  fireEvent.click(button('Undo'));
  expect(tile('Clock, Small')).toBeTruthy();
  expect(button('Undo').getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(button('Cancel'));
  expect(ended).toBe(true);
  expect(sent).toEqual([]);
  expect(page.commit).not.toHaveBeenCalled();
});

test('a discarded change leaves Home as it was', async () => {
  open();
  press(tile('Clock'), 'Delete');
  expect(localStorage.getItem('orbis-home-draft-v1:1')).toContain('storage');
  fireEvent.click(button('Cancel'));
  fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
  await waitFor(() => expect(ended).toBe(true));
  expect(document.querySelectorAll('[data-home-tile]')).toHaveLength(3);
  expect(localStorage.getItem('orbis-home-draft-v1:1')).toBeNull();
  expect(sent).toEqual([]);
});

test('Done saves the widgets first, then the arrangement', async () => {
  open();
  press(tile('Clock'), 'Delete');
  fireEvent.click(button('Done'));
  await waitFor(() => expect(ended).toBe(true));
  expect(sent).toEqual([{ body: { widgets: [], order: ['applications', 'storage'] }, match: '"one"' }]);
  const [{ workspace: kept }] = page.commit.mock.calls[0] as [{ workspace: typeof workspace }];
  expect(kept.hidden).toEqual(['activity', 'attention']);
  expect(kept.grid?.middle).toEqual({
    columns: 4,
    tiles: [
      { id: 'applications', x: 0 },
      { id: 'storage', x: 0 },
    ],
  });
});

test('a refused save says why, keeps the work and sends only what is missing', async () => {
  page.commit.mockRejectedValueOnce(new Error('The disk is full.'));
  open();
  press(tile('Clock'), 'Delete');
  fireEvent.click(button('Done'));
  expect((await screen.findByRole('alert')).textContent).toBe('The disk is full.');
  expect(ended).toBe(false);
  expect(tile('Clock')).toBeNull();
  server.places = sent[0]?.body as typeof places;
  fireEvent.click(button('Done'));
  await waitFor(() => expect(ended).toBe(true));
  expect(sent).toHaveLength(1);
  expect(page.commit).toHaveBeenCalledTimes(2);
});

test('a Home changed elsewhere is replaced only after a question', async () => {
  open();
  press(tile('Clock'), 'Delete');
  server.preferences = { ...server.preferences, workspace: { ...start.workspace, hidden: ['activity'] } };
  fireEvent.click(button('Done'));
  const question = await screen.findByRole('dialog', { name: 'Replace the newer Home?' });
  expect(sent).toEqual([]);
  fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
  expect(ended).toBe(false);
  fireEvent.click(button('Done'));
  fireEvent.click(await screen.findByRole('button', { name: 'Replace' }));
  await waitFor(() => expect(ended).toBe(true));
  expect(sent).toHaveLength(1);
  expect(page.commit).toHaveBeenCalledTimes(1);
});

test('discarding after a Home was changed elsewhere writes nothing', async () => {
  open();
  press(tile('Clock'), 'Delete');
  server.preferences = { ...server.preferences, workspace: { ...start.workspace, hidden: ['activity'] } };
  fireEvent.click(button('Done'));
  const question = await screen.findByRole('dialog', { name: 'Replace the newer Home?' });
  fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
  server.preferences = { ...server.preferences, workspace: { ...start.workspace, hidden: ['storage'] } };
  fireEvent.click(button('Cancel'));
  fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
  await waitFor(() => expect(ended).toBe(true));
  expect(sent).toEqual([]);
  expect(page.commit).not.toHaveBeenCalled();
  expect(page.update).not.toHaveBeenCalled();
});

test('Done takes a half saved Home back when every step was undone', async () => {
  page.commit.mockRejectedValueOnce(new Error('The disk is full.'));
  open();
  press(tile('Clock'), 'Delete');
  fireEvent.click(button('Done'));
  await screen.findByRole('alert');
  server.places = sent[0]?.body as typeof places;
  fireEvent.click(button('Undo'));
  fireEvent.click(button('Done'));
  await waitFor(() => expect(ended).toBe(true));
  expect(sent.map(({ body }) => body)).toEqual([{ widgets: [], order: ['applications', 'storage'] }, places]);
  expect(page.commit).toHaveBeenCalledTimes(1);
});

test('a save whose answer got lost is taken back in both places, without what others changed since', async () => {
  page.commit.mockImplementationOnce(async ({ workspace }) => {
    server.preferences = { ...server.preferences, workspace: { ...workspace, pinnedApps: ['maps:store'] } };
    throw new Error('Orbis did not answer.');
  });
  open();
  press(tile('Recent operations'), 'Delete');
  fireEvent.click(button('Done'));
  await screen.findByRole('alert');
  server.places = sent[0]?.body as typeof places;
  fireEvent.click(button('Cancel'));
  fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
  await waitFor(() => expect(ended).toBe(true));
  expect(sent.at(-1)?.body).toEqual(places);
  expect(page.commit.mock.calls.at(-1)?.[0]).toEqual({ workspace: { ...start.workspace, pinnedApps: ['maps:store'] } });
});

const changedNow = () => Object.assign(new Error('Changed meanwhile.'), { status: 412 });
const discard = async () => {
  fireEvent.click(button('Cancel'));
  fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
  await waitFor(() => expect(ended).toBe(true));
};

test('a Home saved elsewhere at the same moment is replaced only after a question', async () => {
  page.commit.mockImplementationOnce(async () => {
    server.preferences = { ...server.preferences, workspace: { ...start.workspace, hidden: ['activity'] } };
    arrangement = 'second';
    throw changedNow();
  });
  open();
  press(tile('Recent operations'), 'Delete');
  fireEvent.click(button('Done'));
  fireEvent.click(await screen.findByRole('button', { name: 'Replace' }));
  await waitFor(() => expect(ended).toBe(true));
  expect(page.commit.mock.calls.map(([, , revision]) => revision)).toEqual(['first', 'second']);
});

test('discarding leaves what somebody else saves at the same moment', async () => {
  const theirs = { ...start.workspace, hidden: ['activity' as const] };
  page.commit
    .mockImplementationOnce(async ({ workspace }) => {
      server.preferences = { ...server.preferences, workspace };
      throw new Error('Orbis did not answer.');
    })
    .mockImplementationOnce(async () => {
      server.preferences = { ...server.preferences, workspace: theirs };
      arrangement = 'second';
      throw changedNow();
    });
  open();
  press(tile('Recent operations'), 'Delete');
  fireEvent.click(button('Done'));
  await screen.findByRole('alert');
  await discard();
  expect(page.commit.mock.calls.map(([, , revision]) => revision)).toEqual(['first', 'first']);
  expect(server.preferences.workspace).toEqual(theirs);
});

test('the first save is taken back although the second one never arrived', async () => {
  page.commit.mockRejectedValueOnce(new Error('The disk is full.'));
  open();
  press(tile('Clock'), 'Delete');
  fireEvent.click(button('Done'));
  await screen.findByRole('alert');
  server.places = sent[0]?.body as typeof places;
  press(tile('Recent operations'), 'Delete');
  answer = () => Promise.reject(new Error('No connection.'));
  fireEvent.click(button('Done'));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('No connection.'));
  answer = undefined;
  await discard();
  expect(sent).toHaveLength(2);
  expect(sent[1]?.body).toEqual(places);
});

test('a save does not wait for a connection that the browser misses', async () => {
  open();
  press(tile('Clock'), 'Delete');
  await act(async () => undefined);
  onlineManager.setOnline(false);
  answer = () => Promise.reject(new Error('No connection.'));
  fireEvent.click(button('Done'));
  expect((await screen.findByRole('alert')).textContent).toBe('No connection.');
  expect(button('Undo').getAttribute('aria-disabled')).toBe('false');
  answer = undefined;
  fireEvent.click(button('Done'));
  await waitFor(() => expect(ended).toBe(true));
});

test('nothing can be changed or thrown away while Home is saved', async () => {
  const answer = Promise.withResolvers<void>();
  page.commit.mockReturnValue(answer.promise);
  open();
  press(tile('Clock'), '+');
  fireEvent.click(button('Done'));
  await waitFor(() => expect(page.commit).toHaveBeenCalled());
  const element = document.querySelector('[data-home-tile="storage"]');
  expect((element?.parentElement as HTMLElement).inert).toBe(true);
  press(element, 'Delete');
  fireEvent.click(button('Undo'));
  fireEvent.click(button('Cancel'));
  fireEvent.click(button('Done'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.querySelectorAll('[data-home-tile]')).toHaveLength(3);
  await waitFor(() => expect(button('Done').getAttribute('aria-busy')).toBe('true'));
  expect(['Undo', 'Cancel', 'Add'].map((name) => button(name).getAttribute('aria-disabled'))).toEqual(['true', 'true', 'true']);
  await act(async () => answer.resolve());
  expect(ended).toBe(true);
  expect(page.commit).toHaveBeenCalledTimes(1);
  expect((page.commit.mock.calls[0]?.[0] as { workspace: typeof workspace }).workspace.hidden).toEqual(['activity', 'attention']);
  expect((element?.parentElement as HTMLElement).inert).toBe(false);
});

test('a tile is carried with the keys, and said out loud', async () => {
  open();
  const words = () => document.querySelector('#home-move-help + output')?.textContent;
  press(tile('Clock'), ' ');
  expect(words()).toBe('Clock picked up.');
  press(tile('Clock'), 'ArrowRight');
  expect(words()).toBe('Column 4.');
  press(tile('Clock'), 'Escape');
  expect(words()).toBe('Put back.');
  press(tile('Clock'), ' ');
  press(tile('Clock'), 'ArrowRight');
  await act(async () => void press(tile('Clock'), 'Enter'));
  expect(words()).toContain('Clock placed. Column 4');
  expect(button('Undo').getAttribute('aria-disabled')).toBe('false');
});

test('the plus in Applications opens the list of apps, and one press adds one', async () => {
  open();
  const plus = document.querySelector('.workspace-app-add') as HTMLElement;
  plus.getBoundingClientRect = () => new DOMRect(10, 10, 100, 60);
  const press = { button: 0, isPrimary: true, pointerId: 1, clientX: 20, clientY: 20 };
  fireEvent.pointerDown(plus, press);
  fireEvent.pointerUp(plus, press);
  const list = within(await screen.findByRole('toolbar', { name: 'Apps on Home' }));
  fireEvent.change(list.getByRole('searchbox'), { target: { value: 'app 7' } });
  expect(list.queryByText('App 1')).toBeNull();
  fireEvent.click(list.getByRole('button', { name: 'App 7' }));
  expect(document.querySelector('[data-app="app7:store"]')).not.toBeNull();
  expect(list.getByRole('button', { name: 'App 7' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(button('Undo'));
  expect(document.querySelector('[data-app="app7:store"]')).toBeNull();
});
