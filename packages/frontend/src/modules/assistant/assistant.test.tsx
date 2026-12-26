import type { AssistantAction, AssistantConversation, AssistantLive, AssistantStatus } from '@runtipi/common/schemas/assistant';
import { widgetTypes } from '@runtipi/common/schemas/widget-preview';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Assistant } from './assistant';
import { openAssistant } from './assistant-access';
import { AssistantSettings } from './assistant-settings';

type Handlers = { event: (event: MessageEvent<string>) => void; error: (event: Event) => void };
const request = vi.hoisted(() => vi.fn<(url: string, init?: RequestInit) => Promise<Response>>());
const streams = vi.hoisted(() => [] as { url: string; handlers: Handlers; closed: boolean }[]);
vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: request }));
vi.mock('@/lib/dashboard-event-stream', () => ({
  openDashboardEventStream: (url: URL, handlers: Handlers) => {
    const stream = { url: url.pathname, handlers, closed: false };
    streams.push(stream);
    return () => {
      stream.closed = true;
    };
  },
}));
vi.mock('@/desktop/window-visibility', () => ({ useWindowVisible: () => true }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { appearance: { timeFormat: '24h' } } }) }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: true }, userSettings: {} }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const claude = {
  id: 'claude:one',
  name: 'Claude Code',
  company: 'Anthropic',
  account: 'one',
  state: 'ready' as const,
  chosen: true,
  hint: 'Uses the installation and sign-in of one.',
  plan: 'Claude Max 5x subscription',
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
  saved = undefined;
  refusal = '';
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
    if (url === '/api/assistant') return Response.json(status);
    if (full && url.endsWith('/messages')) return Response.json({ message: 'Two answers are being written already.' }, { status: 409 });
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

const show = (question?: string) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Assistant />
        <AssistantSettings />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  act(() => openAssistant(question));
};
const question = () => screen.findByRole('textbox', { name: 'Your question' });

it('fills in the question from the search without sending it, then shows the answer while it is written', async () => {
  show('Which apps run?');
  expect(await question()).toHaveValue('Which apps run?');
  expect(await screen.findByText(/go to Anthropic/)).toBeInTheDocument();
  expect(sent('POST', '/messages')).toHaveLength(0);
  await userEvent.type(await question(), '{Enter}');
  expect(await screen.findByText('Thinking…')).toBeInTheDocument();
  expect(await question()).toHaveValue('');
  await waitFor(() => expect(streams.at(-1)?.url).toBe('/api/assistant/conversations/c1/live'));
  live({
    parts: [
      { type: 'tool', title: 'List apps' },
      { type: 'text', text: 'Jelly' },
    ],
  });
  expect(await screen.findByText('Looked at: List apps')).toBeInTheDocument();
  live({ parts: [{ type: 'text', text: 'Jellyfin runs.' }], state: 'done' }, false);
  expect(await screen.findByText('Jellyfin runs.')).toBeInTheDocument();
  expect(streams.at(-1)?.closed).toBe(true);
  expect(await screen.findByRole('button', { name: 'Send' })).toBeInTheDocument();
});

it('keeps the text when a question is refused, and the answer when the connection breaks', async () => {
  show('Hello');
  await screen.findByText(/go to Anthropic/);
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

it('changes something only after a click, and names a destructive action on its button', async () => {
  show('Restart it');
  await screen.findByText(/go to Anthropic/);
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  live({ parts: [{ ...action }] }, true);
  const box = await screen.findByRole('region', { name: 'Restart an app' });
  expect(within(box).getByText('jellyfin:store')).toBeInTheDocument();
  expect(sent('POST', '/actions/')).toHaveLength(0);
  await userEvent.click(within(box).getByRole('button', { name: 'Confirm: Restart an app' }));
  expect(await within(box).findByText('Done.')).toBeInTheDocument();
  expect(sent('POST', '/actions/a1').map(([, init]) => init?.body)).toEqual(['{"confirm":true}']);
  live({ parts: [{ ...action, title: 'Uninstall an app', destructive: true }] }, true);
  const danger = await screen.findByRole('region', { name: 'Uninstall an app' });
  expect(within(danger).getByRole('button', { name: 'Uninstall an app' })).toBeInTheDocument();
  await userEvent.click(within(danger).getByRole('button', { name: 'Cancel' }));
  expect(await within(danger).findByText('Declined. Nothing was changed.')).toBeInTheDocument();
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
  expect(await screen.findByText('You can use this widget. Add it on Home under Edit, Layout options, Add widget.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Review Hello' })).toBeNull();
  expect(screen.queryByText('Good morning')).toBeNull();
  expect(sent('POST', '/widgets/drafts/hello/approve')).toHaveLength(1);
});

it('loads no picture and opens no address that an answer contains', async () => {
  show('Hi');
  await screen.findByText(/go to Anthropic/);
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  live({ parts: [{ type: 'text', text: '![x](https://evil.test/a) [here](https://evil.test/b) <img src="https://evil.test/c">' }] });
  const text = await screen.findByText(/https:\/\/evil\.test\/b/);
  expect(text.closest('[role="dialog"]')?.querySelector('img, a[href*="evil"]')).toBeNull();
});

it('deletes a conversation after a confirmation and starts empty', async () => {
  show('First');
  await screen.findByText(/go to Anthropic/);
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(streams).toHaveLength(1));
  await userEvent.click(screen.getByRole('button', { name: 'Conversations' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Delete First' }));
  expect(sent('DELETE', 'c1')).toHaveLength(0);
  await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  expect(await screen.findByText('No conversations yet.')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'New conversation' }));
  expect(await screen.findByText(/Nothing on this server changes/)).toBeInTheDocument();
});

it('says that it is off, and uses an AI tool only after a person chose whose it is', async () => {
  installed = [
    { ...claude, state: 'found', chosen: false, hint: 'Belongs to one.' },
    { ...claude, id: 'claude:two', account: 'two', state: 'found', chosen: false, hint: 'Belongs to two.', plan: undefined },
    { ...codex, id: 'codex', account: undefined, state: 'missing', chosen: false, hint: '', plan: undefined },
  ];
  status = { enabled: false, program: null, programs: [] };
  show();
  expect(await screen.findByText('Ask Orbis is off. Switch it on in the settings.')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
  expect(screen.queryByText('Claude Code of one')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('switch', { name: 'Allow questions' }));
  await waitFor(() => expect(sent('PUT', '/api/assistant').map(([, init]) => init?.body)).toEqual(['{"enabled":true}']));
  expect(await screen.findByText('Claude Code of one')).toBeInTheDocument();
  expect(screen.getAllByText('Claude Max 5x subscription')).toHaveLength(1);
  expect(screen.getByRole('switch', { name: 'Allow questions' })).toBeChecked();
  expect(screen.queryByRole('button', { name: 'Ask Orbis' })).not.toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: /^Use / })).toHaveLength(2);
  act(() => openAssistant());
  expect(await screen.findByText(/Choose in the settings which AI tool/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));

  refusal = 'This is not the Claude Code that Anthropic publishes.';
  await userEvent.click(screen.getByRole('button', { name: 'Use Claude Code of two' }));
  expect(await screen.findByText(refusal)).toBeInTheDocument();
  refusal = '';
  await userEvent.click(screen.getByRole('button', { name: 'Use Claude Code of two' }));
  await userEvent.click(await screen.findByRole('button', { name: 'More for Claude Code of two' }));
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Stop using', 'Install for Orbis']);
  await userEvent.keyboard('{Escape}');
  expect(screen.queryByText(/not the Claude Code/)).not.toBeInTheDocument();
  act(() => openAssistant());
  expect(await screen.findByText(/Claude Code of two answers/)).toBeInTheDocument();
});

it('shows one button for an AI tool and keeps the rest in its menu', async () => {
  installed = [
    { ...claude, id: 'claude:~orbis', account: 'Orbis', managed: true, hint: 'Installed by Orbis.' },
    {
      ...codex,
      id: 'codex:~orbis',
      account: 'Orbis',
      managed: true,
      state: 'signed-out',
      chosen: false,
      hint: 'Installed by Orbis.',
      plan: undefined,
    },
  ];
  status = { enabled: true, program: null, programs: installed };
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Close dialog' }));
  expect(await screen.findByText('Not signed in')).toBeInTheDocument();
  expect(screen.getAllByRole('button').map((one) => one.getAttribute('aria-label') ?? one.textContent)).toEqual([
    'More for Claude Code',
    'Sign in Codex',
    'More for Codex',
  ]);
  await userEvent.click(screen.getByRole('button', { name: 'More for Claude Code' }));
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Stop using', 'Sign in again', 'Update', 'Remove']);
  await userEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
  expect(await screen.findByText('Remove Claude Code and its sign-in?')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('button', { name: 'More for Claude Code' })).toBeInTheDocument();
});
