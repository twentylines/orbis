import type { AssistantAction, AssistantConversation, AssistantLive, AssistantStatus } from '@runtipi/common/schemas/assistant';
import { widgetTypes } from '@runtipi/common/schemas/widget-preview';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PageFrameContext } from '@/desktop/page-frame';
import AskPage from './ask-page';
import { fillAskWindow } from './ask-window';

type Handlers = { event: (event: MessageEvent<string>) => void; error: (event: Event) => void };
const request = vi.hoisted(() => vi.fn<(url: string, init?: RequestInit) => Promise<Response>>());
const streams = vi.hoisted(() => [] as { url: string; handlers: Handlers; closed: boolean }[]);
const state = vi.hoisted(() => ({ ready: true }));
const launch = vi.hoisted(() => vi.fn(() => true));
vi.mock('@/desktop/app-launcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/desktop/app-launcher')>()),
  useAppLauncher: () => launch,
}));
vi.mock('./use-ask-rows', () => ({
  useAskRows: () => ({
    rows: [],
    asks: true,
    pending: false,
    nameOf: () => undefined,
    launchOf: (urn: string) => (urn === 'jellyfin:store' ? { urn, name: 'Jellyfin' } : undefined),
  }),
}));
vi.mock('@/context/user-context', () => ({ useUserContext: () => ({ sessionAbortSignal: new AbortController().signal }) }));
vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: request }));
vi.mock('@/lib/dashboard-upload', () => ({
  sendUpload: async ({ body }: { body: File }) => ({
    status: 201,
    text: JSON.stringify({ id: `id-${body.name}`, name: body.name, size: body.size, kind: 'text' }),
  }),
}));
vi.mock('@/lib/dashboard-event-stream', () => ({
  openDashboardEventStream: (url: URL, handlers: Handlers) => {
    const stream = { url: url.pathname, handlers, closed: false };
    streams.push(stream);
    return () => {
      stream.closed = true;
    };
  },
}));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { appearance: { timeFormat: '24h' } } }) }));
vi.mock('@/context/app-context', () => ({
  useAppContext: () => ({ user: { id: 1, operator: true }, userSettings: {}, assistantReady: state.ready }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const claude = {
  id: 'claude:one',
  name: 'Claude Code',
  company: 'Anthropic',
  account: 'one',
  state: 'ready' as const,
  chosen: true,
  hint: 'Uses the installation and sign-in of one.',
};
const codex = { ...claude, id: 'codex:one', name: 'Codex', company: 'OpenAI' };
const action: AssistantAction = {
  type: 'action',
  id: 'a1',
  title: 'Restart an app',
  details: [{ label: 'App', value: 'jellyfin:store' }],
  destructive: false,
  state: 'waiting',
  at: 0,
};
const manifest = {
  api: 1 as const,
  engine: '1.0',
  id: 'hello',
  name: 'Hello',
  version: '1.0.0',
  sizes: ['medium' as const],
  data: [],
  screenshots: [],
  changes: [],
};
const drawn = {
  digest: 'd',
  from: 'ai',
  ok: true,
  messages: [],
  content: {
    manifest,
    css: '',
    assets: [],
    types: widgetTypes(manifest),
    nodes: [{ type: 'element', tag: 'p', children: [{ type: 'text', text: ['Good morning'] }] }],
  },
};
let full = false;
let queues = false;
let slow: Promise<void> | undefined;
let running: string | null = null;
let refusal = '';
let installed: AssistantStatus['programs'];
let widgets: object[];
let status: AssistantStatus;
let saved: AssistantConversation | undefined;
const answer = () => saved?.messages.at(-1) as AssistantConversation['messages'][number];
const live = (change: Partial<AssistantLive['message'] & object>, running = true) => {
  Object.assign(answer(), change);
  const data = JSON.stringify({ running, message: answer() });
  act(() => streams.at(-1)?.handlers.event(new MessageEvent('message', { data })));
};
const sent = (method: string, part: string) => request.mock.calls.filter(([url, init]) => init?.method === method && url.includes(part));

beforeEach(() => {
  callFor.mockClear();
  state.ready = true;
  localStorage.clear();
  sessionStorage.clear();
  saved = undefined;
  refusal = '';
  queues = false;
  slow = undefined;
  running = null;
  installed = [claude, codex];
  widgets = [{ id: 'hello', builtin: false, draft: { ok: true, from: 'ai', manifest: null } }];
  status = { enabled: true, program: null, programs: [claude, codex] };
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
  request.mockImplementation(async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url === '/api/assistant' && init?.method === 'PUT') {
      status = { enabled: body.enabled, program: null, programs: installed };
      return Response.json(body);
    }
    if (url === '/api/widgets') return Response.json({ widgets, manage: true });
    if (url === '/api/themes') return Response.json({ manage: true, problem: null, themes: [] });
    if (url.endsWith('/drafts/hello')) return Response.json(drawn);
    if (url.endsWith('/drafts/hello/approve')) return Response.json({ approved: true });
    if (url === '/api/assistant/programs') {
      if (refusal) return Response.json({ message: refusal }, { status: 409 });
      status.programs = status.programs.map((one) =>
        one.id === body.program ? { ...one, chosen: body.use, state: body.use ? 'ready' : 'found' } : one,
      );
      return Response.json(status);
    }
    if (url === '/api/assistant/running') return Response.json({ conversations: running ? [running] : [] });
    if (url === '/api/assistant') {
      await slow;
      return Response.json(status);
    }
    if (full && url.endsWith('/messages')) return Response.json({ message: 'Two answers are being written already.' }, { status: 409 });
    if (queues && saved && url.endsWith('/messages')) {
      saved = { ...saved, queued: [{ id: 'w1', text: body.text, at: 0 }] };
      return Response.json(saved);
    }
    if (url.endsWith('/steer')) {
      if (refusal) return Response.json({ message: refusal }, { status: 409 });
      return Response.json(saved);
    }
    if (url.endsWith('/messages')) {
      const messages = [...(saved?.messages ?? [])];
      messages.push({ id: `q${messages.length}`, role: 'person', at: 0, parts: [{ type: 'text', text: body.text }] });
      messages.push({ id: `a${messages.length}`, role: 'assistant', at: 0, parts: [], state: 'running' });
      saved = { id: 'c1', title: body.text, createdAt: 0, updatedAt: 0, messages };
      return Response.json(saved);
    }
    if (url.includes('/actions/')) {
      Object.assign(answer().parts.find((part) => part.type === 'action') ?? {}, { state: body.confirm ? 'done' : 'declined' });
      return Response.json(saved);
    }
    if (url.endsWith('/conversations')) return Response.json({ conversations: saved ? [saved] : [] });
    if (init?.method === 'DELETE') {
      saved = undefined;
      return Response.json({ removed: true });
    }
    return saved ? Response.json(saved) : Response.json({ message: 'This conversation is no longer there.' }, { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  request.mockReset();
  streams.length = 0;
  vi.unstubAllGlobals();
});

const callFor = vi.fn();
const frame = { wide: true, categories: 'windows' as const, inUse: () => true, callFor };
const show = (question = '', address = '/ask') => {
  if (question) fillAskWindow(question);
  const router = createMemoryRouter(
    [
      { path: '/ask', element: <AskPage /> },
      { path: '*', element: 'Elsewhere' },
    ],
    { initialEntries: [address] },
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PageFrameContext.Provider value={frame}>
        <RouterProvider router={router} />
      </PageFrameContext.Provider>
    </QueryClientProvider>,
  );
  return router;
};
const question = () => screen.findByRole('textbox', { name: 'Your question' });

it('fills in the question from the search without sending it, then shows the answer while it is written', async () => {
  show('Which apps run?');
  expect(await question()).toHaveValue('Which apps run?');
  expect(await screen.findByRole('button', { name: /^Model/ })).toBeInTheDocument();
  expect(sent('POST', '/messages')).toHaveLength(0);
  await userEvent.type(await question(), '{Enter}');
  expect(await screen.findByRole('button', { name: 'Stop' })).toBeInTheDocument();
  expect(await question()).toHaveValue('');
  await waitFor(() => expect(streams.at(-1)?.url).toBe('/api/assistant/conversations/c1/live'));
  live({
    parts: [
      { type: 'tool', title: 'List apps' },
      { type: 'text', text: 'Jelly' },
    ],
  });
  expect(await screen.findByRole('button', { name: 'List apps' })).toBeInTheDocument();
  live({ parts: [{ type: 'text', text: 'Jellyfin runs.' }], state: 'done' }, false);
  await waitFor(() => expect(screen.getByRole('log')).toHaveTextContent('Jellyfin runs.'));
  expect(streams.at(-1)?.closed).toBe(true);
  expect(await screen.findByRole('button', { name: 'Send' })).toBeInTheDocument();
});

it('sends files without a word, and gives them back when the question was refused', async () => {
  show();
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  const picker = document.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
  await userEvent.upload(picker, [new File(['a'], 'server.log')]);
  expect(await question()).toHaveFocus();
  full = true;
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(await screen.findByText('Two answers are being written already.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Remove server.log' })).toBeInTheDocument();
  full = false;
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  const bodies = sent('POST', '/messages').map(([, init]) => JSON.parse(String(init?.body)));
  expect(bodies).toMatchObject([
    { text: '', files: ['id-server.log'] },
    { text: '', files: ['id-server.log'] },
  ]);
  expect(screen.queryByRole('button', { name: 'Remove server.log' })).toBeNull();
});

it('sends an error once, in a conversation of its own, and keeps what was being written', async () => {
  show('Hello');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  await userEvent.type(await question(), 'Half a tho');
  const context = { action: 'Install Immich', app: 'immich:store', taskId: 't1' };
  const press = () => act(() => fillAskWindow('Install Immich failed: port in use', { report: context }));
  press();
  press();
  await waitFor(() => expect(sent('POST', '/messages')).toHaveLength(2));
  const body = JSON.parse(String(sent('POST', '/messages')[1]?.[1]?.body));
  expect(body).toMatchObject({ text: 'Install Immich failed: port in use', context });
  expect(body.conversation).toBeUndefined();
  expect(sent('POST', '/stop')).toHaveLength(0);
  expect(await question()).toHaveValue('Half a tho');
  await waitFor(() => expect(streams).toHaveLength(2));
  press();
  expect(sent('POST', '/messages')).toHaveLength(2);
});

it('sends a question that came from a search at once, with the usual mode, and starts anew for the next one', async () => {
  status = { ...status, mode: 'auto' };
  show();
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  const press = (words: string) => act(() => fillAskWindow(words, { now: true }));
  press('Why is it slow?');
  press('Why is it slow?');
  await waitFor(() => expect(sent('POST', '/messages')).toHaveLength(1));
  const body = JSON.parse(String(sent('POST', '/messages')[0]?.[1]?.body));
  expect(body).toMatchObject({ text: 'Why is it slow?', mode: 'auto' });
  expect(body.context).toBeUndefined();
  expect(await question()).toHaveFocus();
  await waitFor(() => expect(streams).toHaveLength(1));
  press('And now?');
  await waitFor(() => expect(sent('POST', '/messages')).toHaveLength(2));
  expect(JSON.parse(String(sent('POST', '/messages')[1]?.[1]?.body)).conversation).toBeUndefined();
});

it('keeps a question from a search in the line while no AI tool is connected', async () => {
  state.ready = false;
  fillAskWindow('Why is it slow?', { now: true });
  show();
  expect(await screen.findByRole('button', { name: 'Open settings' })).toBeInTheDocument();
  expect(sent('POST', '/messages')).toHaveLength(0);
});

it('asks about every change after an error, whatever was allowed before, and tells two tasks with the same error apart', async () => {
  status = { ...status, mode: 'full', allowsFull: true };
  show();
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  const press = (taskId: string) => act(() => fillAskWindow('Port in use', { report: { action: 'Install Immich', taskId } }));
  press('t1');
  await waitFor(() => expect(sent('POST', '/messages')).toHaveLength(1));
  await waitFor(() => expect(streams).toHaveLength(1));
  press('t2');
  await waitFor(() => expect(sent('POST', '/messages')).toHaveLength(2));
  for (const [, init] of sent('POST', '/messages')) expect(JSON.parse(String(init?.body)).mode).toBe('ask');
});

it('takes a question during an answer, and follows it when the server sends it', async () => {
  show('Hello');
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  await userEvent.type(await question(), '{Enter}');
  await waitFor(() => expect(streams).toHaveLength(1));
  queues = true;
  await userEvent.type(await question(), 'And Immich?{Enter}');
  expect(await screen.findByText('ASK_QUEUED')).toBeInTheDocument();
  const first = answer();
  live({ parts: [{ type: 'text', text: 'Hi.' }], state: 'done' }, false);
  saved = {
    ...(saved as AssistantConversation),
    queued: [],
    messages: [
      { id: 'q0', role: 'person', at: 0, parts: [{ type: 'text', text: 'Hello' }] },
      first,
      { id: 'q2', role: 'person', at: 0, parts: [{ type: 'text', text: 'And Immich?' }] },
      { id: 'a3', role: 'assistant', at: 0, parts: [], state: 'running' },
    ],
  };
  await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
  expect(screen.queryByText('ASK_QUEUED')).toBeNull();
  expect(screen.getAllByText('And Immich?')).toHaveLength(1);
});

it('hands a waiting question to the running answer, says why when it cannot, and takes over the whole history once it was read', async () => {
  show('Hello');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  queues = true;
  await userEvent.type(await question(), 'And Immich?{Enter}');
  await screen.findByText('ASK_QUEUED');
  expect(screen.queryByRole('button', { name: /STEER/ })).toBeNull();
  const tell = (data: Partial<AssistantLive>) =>
    act(() => streams.at(-1)?.handlers.event(new MessageEvent('message', { data: JSON.stringify({ running: true, message: null, ...data }) })));
  tell({ steerable: true });
  refusal = 'The answer is about to end.';
  await userEvent.click(await screen.findByRole('button', { name: 'ASK_QUEUED_STEER: And Immich?' }));
  expect(await screen.findByText(refusal)).toBeInTheDocument();
  expect(sent('POST', '/queued/w1/steer')).toHaveLength(1);
  expect(screen.getByText('ASK_QUEUED')).toBeInTheDocument();
  const [asked, first] = saved?.messages ?? [];
  if (!asked || !first) throw new Error('nothing was asked');
  const next = { id: 'a9', role: 'assistant' as const, at: 0, parts: [{ type: 'text' as const, text: 'Immich too.' }], state: 'running' as const };
  const read = { id: 'q9', role: 'person' as const, at: 0, parts: [{ type: 'text' as const, text: 'And Immich?' }] };
  tell({ steerable: true, queued: [], messages: [asked, { ...first, state: 'done' }, read, next], message: next });
  await waitFor(() => expect(screen.getByRole('log')).toHaveTextContent('Immich too.'));
  expect(screen.getAllByText('And Immich?')).toHaveLength(1);
  expect(screen.queryByText('ASK_QUEUED')).toBeNull();
});

it('names the last model while the AI tools are still read, and lets nobody change it', async () => {
  show();
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  cleanup();
  let go: () => void = () => undefined;
  slow = new Promise((resolve) => {
    go = resolve;
  });
  show();
  const model = await screen.findByRole('button', { name: /^Model/ });
  expect(model).toBeDisabled();
  expect(model).toHaveTextContent('Claude Code');
  act(() => go());
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
});

it('goes to the conversation the server works on, and catches up when the line was silent', async () => {
  const at = { at: 0, parts: [{ type: 'text' as const, text: 'Asked elsewhere' }] };
  const half = { id: 'a1', role: 'assistant' as const, at: 0, parts: [{ type: 'text' as const, text: 'Half' }], state: 'running' as const };
  saved = { id: 'c7', title: 'Asked elsewhere', createdAt: 0, updatedAt: 0, messages: [{ id: 'q1', role: 'person', ...at }, half] };
  running = 'c7';
  const router = show();
  expect(await screen.findByText('Half')).toBeInTheDocument();
  await waitFor(() => expect(router.state.location.search).toBe('?conversation=c7'));
  await waitFor(() => expect(streams).toHaveLength(1));
  Object.assign(answer(), { parts: [{ type: 'text', text: 'Half and the rest' }] });
  act(() => void window.dispatchEvent(new Event('online')));
  await waitFor(() => expect(screen.getByRole('log')).toHaveTextContent('Half and the rest'));
  await waitFor(() => expect(streams).toHaveLength(2));
  expect(streams[0]?.closed).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'New question' }));
  expect(await screen.findByText(/install and set up an app/)).toBeInTheDocument();
  expect(screen.queryByRole('log')).toBeNull();
});

it('keeps the text when a question is refused, and the answer when the connection breaks', async () => {
  show('Hello');
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  full = true;
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(await screen.findByText('Two answers are being written already.')).toBeInTheDocument();
  expect(await question()).toHaveValue('Hello');
  full = false;
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  live({ parts: [{ type: 'text', text: 'Half' }] });
  await screen.findByText('Half');
  act(() => streams[0]?.handlers.error(new Event('error')));
  expect(screen.getByText('Half')).toBeInTheDocument();
  await waitFor(() => expect(streams).toHaveLength(2), { timeout: 4000 });
  live({ state: 'failed', problem: 'Codex stopped before it had finished.' }, false);
  expect(await screen.findByText('Codex stopped before it had finished.')).toBeInTheDocument();
  expect(screen.getByText('Half')).toBeInTheDocument();
});

it('opens a page the assistant asks for once, and again only on a press', async () => {
  const router = show('Add a passkey');
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  live({ parts: [{ type: 'tool', title: 'Open passkeys', pageRequest: { id: 'p1', page: 'passkeys' } }] });
  await waitFor(() => expect(router.state.location.search).toBe('?tab=security&setting=passkeys'));
  await act(() => router.navigate(-1));
  const again = await screen.findByRole('button', { name: 'Open passkeys' });
  expect(router.state.location.pathname).toBe('/ask');
  await userEvent.click(again);
  expect(router.state.location.pathname).toBe('/settings');
});

it('changes something only after a click', async () => {
  show('Restart it');
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  live({ parts: [{ ...action }] }, true);
  const box = await screen.findByRole('region', { name: 'Restart an app' });
  expect(callFor).toHaveBeenCalledOnce();
  expect(within(box).getByText('jellyfin:store')).toBeInTheDocument();
  expect(sent('POST', '/actions/')).toHaveLength(0);
  await userEvent.click(within(box).getByRole('button', { name: 'Allow: Restart an app' }));
  expect(await within(box).findByText('Done')).toBeInTheDocument();
  expect(sent('POST', '/actions/a1').map(([, init]) => init?.body)).toEqual(['{"confirm":true}']);
  live({ parts: [{ ...action, title: 'Uninstall an app', destructive: true }] }, true);
  const danger = await screen.findByRole('region', { name: 'Uninstall an app' });
  expect(within(danger).getByRole('button', { name: 'Allow: Uninstall an app' })).toBeInTheDocument();
  await userEvent.click(within(danger).getByRole('button', { name: 'Decline: Uninstall an app' }));
  expect(await within(danger).findByText('Declined')).toBeInTheDocument();
});

it('opens the review of a widget draft, and says so once it can be used', async () => {
  show('Make me a widget');
  await userEvent.click(await screen.findByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  const part = { type: 'draft' as const, kind: 'widget' as const, id: 'hello', name: 'Hello', digest: 'd', at: 1 };
  live({ parts: [{ ...part, digest: 'older' }], state: 'done' }, false);
  const card = within(await screen.findByRole('region', { name: 'Hello' }));
  expect(await card.findByText('This widget is a draft. It does nothing until you use it.')).toBeTruthy();
  expect(await card.findByText(/This draft was changed since/)).toBeTruthy();
  live({ parts: [part], state: 'done' }, false);
  expect(await card.findByText('Good morning')).toBeTruthy();
  await userEvent.click(card.getByRole('button', { name: 'Review Hello' }));
  const review = within(await screen.findByRole('dialog', { name: 'Use this widget?' }));
  widgets = [{ id: 'hello', builtin: false, active: { manifest: null } }];
  await userEvent.click(await review.findByRole('button', { name: 'Use this widget' }));
  expect(await screen.findByText('You can use this widget. Add it on Home: Edit Home, then Add.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Review Hello' })).toBeNull();
  expect(screen.queryByText('Good morning')).toBeNull();
  expect(sent('POST', '/widgets/drafts/hello/approve')).toHaveLength(1);
});

it('loads no picture and opens no address that an answer contains', async () => {
  show('Hi');
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  live({ parts: [{ type: 'text', text: '![x](https://evil.test/a) [here](https://evil.test/b) <img src="https://evil.test/c">' }] });
  const text = await screen.findByText(/https:\/\/evil\.test\/b/);
  expect(text.closest('[role="log"]')?.querySelector('img, a[href*="evil"]')).toBeNull();
});

it('deletes a conversation after a confirmation and starts empty', async () => {
  show('First');
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  await userEvent.click(screen.getByRole('button', { name: 'Earlier questions' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Delete First' }));
  expect(sent('DELETE', 'c1')).toHaveLength(0);
  await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  expect(await screen.findByText('No questions yet')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Earlier questions' }));
  expect(await screen.findByText(/install and set up an app/)).toBeInTheDocument();
});

it('goes on with its conversation after a reload, and keeps the choice of the model', async () => {
  const router = show('Hello');
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(router.state.location.search).toBe('?conversation=c1'));
  live({ parts: [{ type: 'text', text: 'Good day.' }], state: 'done' }, false);
  cleanup();
  show('', '/ask?conversation=c1');
  expect(await screen.findByText('Good day.')).toBeInTheDocument();
});

it('says what is missing when no AI tool is connected', async () => {
  state.ready = false;
  const router = show();
  expect(screen.queryByRole('textbox')).toBeNull();
  await userEvent.click(await screen.findByRole('button', { name: 'Open settings' }));
  expect(router.state.location.pathname + router.state.location.search).toBe('/settings?tab=integrations&setting=assistant');
});

it('opens an app once using its dashboard launch request', async () => {
  show('Open Jellyfin');
  await waitFor(() => expect(screen.getByRole('button', { name: /^Model/ })).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  const parts = [{ type: 'tool' as const, title: 'Open Jellyfin', pageRequest: { id: 'open-1', page: { app: 'jellyfin:store' } } }];
  live({ parts });
  await waitFor(() => expect(launch).toHaveBeenCalledExactlyOnceWith({ urn: 'jellyfin:store', name: 'Jellyfin' }));
  live({ parts, state: 'done' }, false);
  expect(launch).toHaveBeenCalledTimes(1);
});
