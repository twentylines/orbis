import type { AssistantAction, AssistantConversation, AssistantMessage } from '@runtipi/common/schemas/assistant';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'react-hot-toast';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppearanceReview } from '../assistant/assistant-draft';
import { AskNotice } from './ask-notice';

const request = vi.hoisted(() => vi.fn());
const events = vi.hoisted(() => ({ tell: (_data: object): void => undefined }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/use-refusal', () => ({ useRefusal: () => undefined }));
vi.mock('@/lib/dashboard-json', () => ({ requestJson: request, readJson: request }));
vi.mock('../themes/theme-choice', () => ({ choiceMayDiffer: () => undefined }));
vi.mock('@/components/app-logo/app-logo', () => ({ AppLogo: () => null }));
vi.mock('@/lib/dashboard-event-stream', () => ({
  openDashboardEventStream: (_url: URL, { event }: { event: (event: { data: string }) => void }) => {
    events.tell = (data) => event({ data: JSON.stringify(data) });
    return () => undefined;
  },
}));

const card = (id: string, title: string): AssistantAction => ({
  type: 'action',
  id,
  title,
  details: [],
  destructive: false,
  state: 'waiting',
  at: 0,
});
const talk = (id: string, message: Partial<AssistantMessage>, queued: AssistantConversation['queued'] = []): AssistantConversation => ({
  id,
  title: id,
  createdAt: 0,
  updatedAt: 0,
  queued,
  messages: [{ id: `${id}-1`, role: 'assistant', at: 0, parts: [], state: 'done', ...message }],
});
let saved: Record<string, AssistantConversation>;
const notice = (ids: string[]) => (
  <QueryClientProvider client={new QueryClient()}>
    <AskNotice ids={ids} checked={1} />
    <Toaster />
  </QueryClientProvider>
);
const settled = () => act(() => new Promise((done) => setTimeout(done, 800)));

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  request.mockImplementation(async (url: string, { body }: { body?: { confirm: boolean } } = {}) => {
    const [, , , , id = '', , action] = url.split('/');
    if (action && body) saved[id] = talk(id, { parts: [] });
    return saved[id];
  });
});
afterEach(() => {
  cleanup();
  request.mockReset();
  vi.unstubAllGlobals();
});

it('asks for what two conversations wait for, one after the other', async () => {
  saved = { c1: talk('c1', { parts: [card('n1', 'Restart Jellyfin')] }), c2: talk('c2', { parts: [card('n2', 'Update Immich')] }) };
  render(notice(['c1', 'c2']));
  const first = await screen.findByRole('button', { name: 'Allow: Restart Jellyfin' });
  await waitFor(() => expect(document.querySelector('.ask-call-count')).not.toBeNull());
  expect(screen.queryByRole('button', { name: 'Allow: Update Immich' })).toBeNull();
  await settled();
  await userEvent.click(first);
  const second = await screen.findByRole('button', { name: 'Allow: Update Immich' });
  await settled();
  await userEvent.click(second);
  const decided = request.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/actions/'));
  expect(decided).toEqual(['/api/assistant/conversations/c1/actions/n1', '/api/assistant/conversations/c2/actions/n2']);
});

it('keeps following a conversation whose next question goes out by itself', async () => {
  const queued = [{ id: 'q1', text: 'And Immich?', at: 0 }];
  saved = { c3: talk('c3', { state: 'running' }, queued) };
  render(notice(['c3']));
  await waitFor(() => expect(request).toHaveBeenCalled());
  await settled();
  const { messages } = talk('c3', { state: 'done' });
  saved.c3 = talk('c3', { state: 'done' }, queued);
  act(() => events.tell({ running: false, message: messages[0], queued }));
  await settled();
  saved.c3 = talk('c3', { id: 'c3-2', state: 'running', parts: [card('n3', 'Update Immich')] });
  await screen.findByRole('button', { name: 'Allow: Update Immich' }, { timeout: 4000 });
});

it('applies a reviewed theme only after the server gave this window the right to it', async () => {
  const review: AssistantAction = {
    ...card('n4', 'Install theme: Night'),
    state: 'running',
    reviewing: true,
    appearance: { digest: 'd' },
    approval: {
      tool: 'install_theme',
      target: { kind: 'theme', id: 'night', name: 'Night' },
      changes: [],
      access: { network: [], folders: [], addresses: [], complete: true },
      effects: { restart: false, downtime: false, dataLoss: false, irreversible: false, disconnect: false, warnings: [] },
      revision: 'r',
    },
  };
  const onDone = vi.fn();
  const onClaim = vi.fn(async () => {
    throw new Error('This review is no longer open.');
  });
  render(<AppearanceReview action={review} pending={false} onClaim={onClaim} onDone={onDone} />, {
    wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>,
  });
  await userEvent.click(screen.getByRole('button', { name: 'Install theme' }));
  expect(await screen.findByText('This review is no longer open.')).toBeVisible();
  expect(request).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
  onClaim.mockResolvedValueOnce(undefined as never);
  await userEvent.click(screen.getByRole('button', { name: 'Install theme' }));
  await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/themes/drafts/night/approve', expect.anything());
});
