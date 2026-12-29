import type { AssistantStatus } from '@runtipi/common/schemas/assistant';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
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
    if (url === '/api/assistant/root') {
      if (body.allow && body.password !== 'correct') return Response.json({ message: 'Wrong password.' }, { status: 403 });
      status = { ...status, allowsRoot: body.allow };
      return Response.json({ allowsRoot: body.allow });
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
  expect(await screen.findByRole('switch', { name: 'Orbis Agent' })).not.toBeChecked();
  expect(screen.queryByText('Account one')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('switch', { name: 'Orbis Agent' }));
  await waitFor(() => expect(sent('PUT', '/api/assistant').map(([, init]) => init?.body)).toEqual(['{"enabled":true}']));
  expect(await screen.findByText('Account one')).toBeInTheDocument();
  expect(screen.getAllByText('Claude Max 5x')).toHaveLength(1);
  expect(screen.getByRole('switch', { name: 'Orbis Agent' })).toBeChecked();
  expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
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
  const question = await screen.findByRole('dialog', { name: 'Remove Claude Code?' });
  await userEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Remove Claude Code?' })).not.toBeInTheDocument());
  expect(sent('POST', '/manage')).toHaveLength(0);
  expect(screen.getByRole('button', { name: 'More for Claude Code' })).toBeInTheDocument();
});

it('says why an AI tool cannot be used and looks again when asked', async () => {
  const reason = 'Failed to start transient service unit: Connection reset by peer';
  status = { enabled: true, program: null, programs: [{ ...claude, state: 'blocked', hint: reason, plan: undefined }, codex] };
  show();
  expect(await screen.findByText('Claude Code cannot be used right now.')).toBeInTheDocument();
  expect(screen.getByText(reason)).toBeInTheDocument();
  status = { ...status, programs: [claude, codex] };
  await userEvent.click(screen.getByRole('button', { name: 'Try again Claude Code of one' }));
  await waitFor(() => expect(screen.queryByText(reason)).not.toBeInTheDocument());
  expect(screen.getAllByText('Ready')).toHaveLength(2);
});

it('signs in with a code in a small form, and ends the sign-in when it is cancelled', async () => {
  status = {
    enabled: true,
    program: null,
    programs: [{ ...claude, id: 'claude:~orbis', account: 'Orbis', managed: true, state: 'signed-out', chosen: false, plan: undefined }],
  };
  const answers = request.getMockImplementation();
  request.mockImplementation(async (url, init) => {
    if (url === '/api/assistant/login') return Response.json({ id: 'one', url: 'https://example.com/sign-in' });
    if (url === '/api/assistant/finish') return Response.json({});
    return answers?.(url, init) ?? Response.json({});
  });
  show();
  const finished = () => sent('POST', '/finish').map(([, init]) => JSON.parse(String(init?.body)));
  await userEvent.click(await screen.findByRole('button', { name: 'Sign in Claude Code' }));
  expect(await screen.findByRole('link', { name: 'Open the sign-in page' })).toHaveAttribute('href', 'https://example.com/sign-in');
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(finished()).toEqual([{ id: 'one', cancel: true }]));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole('button', { name: 'Sign in Claude Code' }));
  await userEvent.type(await screen.findByLabelText('Code'), 'abc');
  await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await waitFor(() => expect(finished().at(-1)).toEqual({ id: 'one', code: 'abc' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

it('requires a password to enable commands as root and allows immediate revocation', async () => {
  status.allowsRoot = false;
  show();
  const toggle = await screen.findByRole('switch', { name: 'Commands as root' });
  await userEvent.click(toggle);
  expect(toggle).not.toBeChecked();
  await userEvent.type(screen.getByLabelText('Your password'), 'correct');
  await userEvent.click(screen.getByRole('button', { name: 'Allow commands as root' }));
  await waitFor(() => expect(toggle).toBeChecked());
  expect(screen.queryByLabelText('Your password')).toBeNull();
  await userEvent.click(toggle);
  await waitFor(() => expect(toggle).not.toBeChecked());
  expect(sent('POST', '/root').map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ allow: true, password: 'correct' }, { allow: false }]);
});
