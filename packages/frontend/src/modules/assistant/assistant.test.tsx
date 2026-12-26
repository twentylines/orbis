import type { AssistantStatus } from '@runtipi/common/schemas/assistant';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssistantSettings } from './assistant-settings';

const request = vi.hoisted(() => vi.fn<(url: string, init?: RequestInit) => Promise<Response>>());
vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: request }));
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
let refusal = '';
let installed: AssistantStatus['programs'];
let status: AssistantStatus;
const sent = (method: string, part: string) => request.mock.calls.filter(([url, init]) => init?.method === method && url.includes(part));

beforeEach(() => {
  refusal = '';
  installed = [claude, codex];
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
    if (url === '/api/themes') return Response.json({ manage: true, problem: null, themes: [] });
    if (url === '/api/assistant/programs') {
      if (refusal) return Response.json({ message: refusal }, { status: 409 });
      status.programs = status.programs.map((one) =>
        one.id === body.program ? { ...one, chosen: body.use, state: body.use ? 'ready' : 'found' } : one,
      );
      return Response.json(status);
    }
    if (url === '/api/assistant') return Response.json(status);
    return Response.json({ message: 'Not there.' }, { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  request.mockReset();
  vi.unstubAllGlobals();
});

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <AssistantSettings />
      </MemoryRouter>
    </QueryClientProvider>,
  );

it('says that it is off, and uses an AI tool only after a person chose whose it is', async () => {
  installed = [
    { ...claude, state: 'found', chosen: false, hint: 'Belongs to one.' },
    { ...claude, id: 'claude:two', account: 'two', state: 'found', chosen: false, hint: 'Belongs to two.', plan: undefined },
    { ...codex, id: 'codex', account: undefined, state: 'missing', chosen: false, hint: '', plan: undefined },
  ];
  status = { enabled: false, program: null, programs: [] };
  show();
  expect(await screen.findByRole('switch', { name: 'Allow questions' })).not.toBeChecked();
  expect(screen.queryByText('Claude Code of one')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('switch', { name: 'Allow questions' }));
  await waitFor(() => expect(sent('PUT', '/api/assistant').map(([, init]) => init?.body)).toEqual(['{"enabled":true}']));
  expect(await screen.findByText('Claude Code of one')).toBeInTheDocument();
  expect(screen.getAllByText('Claude Max 5x subscription')).toHaveLength(1);
  expect(screen.getByRole('switch', { name: 'Allow questions' })).toBeChecked();
  expect(screen.queryByRole('button', { name: 'Ask Orbis' })).not.toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: /^Use / })).toHaveLength(2);

  refusal = 'This is not the Claude Code that Anthropic publishes.';
  await userEvent.click(screen.getByRole('button', { name: 'Use Claude Code of two' }));
  expect(await screen.findByText(refusal)).toBeInTheDocument();
  refusal = '';
  await userEvent.click(screen.getByRole('button', { name: 'Use Claude Code of two' }));
  await userEvent.click(await screen.findByRole('button', { name: 'More for Claude Code of two' }));
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Stop using', 'Install for Orbis']);
  await userEvent.keyboard('{Escape}');
  expect(screen.queryByText(/not the Claude Code/)).not.toBeInTheDocument();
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
