import type { AssistantAction, AssistantMessage, AssistantProgram } from '@runtipi/common/schemas/assistant';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AskChat } from './ask-chat';
import { saveChoice, savedChoice, usableChoice } from './ask-models';
import { AskModels } from './ask-picker';
import { useAskDoing } from './use-ask-doing';

const api = vi.hoisted(() => ({
  backupApp: vi.fn(),
  getAppComposeDiff: vi.fn(),
  restartApp: vi.fn(),
  startApp: vi.fn(),
  stopApp: vi.fn(),
  updateAllApps: vi.fn(),
  updateApp: vi.fn(),
}));
const history = vi.hoisted(() => vi.fn());
vi.mock('@/api-client', () => api);
vi.mock('@/lib/dashboard-json', () => ({ readJson: history }));
vi.mock('@/desktop/tasks-validators', () => ({ isTaskHistory: () => true }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: true }, userSettings: {} }) }));
const session = new AbortController();
vi.mock('@/context/user-context', () => ({ useUserContext: () => ({ sessionAbortSignal: session.signal }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = vi.fn();
  vi.clearAllMocks();
  localStorage.clear();
});
afterEach(cleanup);

const client = () => new QueryClient({ defaultOptions: { mutations: { retry: false } } });
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client()}>{children}</QueryClientProvider>;

const program = (id: string, name: string, models: AssistantProgram['models']): AssistantProgram =>
  ({ id, name, company: '', account: 'one', state: 'ready', chosen: true, hint: '', models }) as AssistantProgram;
const claude = program('claude:1', 'Claude Code', [
  { id: 'opus', name: 'Opus', efforts: ['low', 'high'] },
  { id: 'haiku', name: 'Haiku', efforts: [] },
]);
const codex = program('codex:1', 'Codex', [{ id: 'astra', name: 'Astra', efforts: ['high'] }]);

const action = (over: Partial<AssistantAction> = {}): AssistantAction =>
  ({
    type: 'action',
    id: 'a1',
    title: 'Change Jellyfin',
    subject: { name: 'Jellyfin' },
    details: [],
    destructive: false,
    state: 'waiting',
    at: 0,
    approval: {
      tool: 'change_app_settings',
      target: { kind: 'app', id: 'jellyfin:store', name: 'Jellyfin' },
      changes: [{ label: 'Clean up', before: 'Never', after: 'Daily' }],
      access: { network: [], folders: ['/cache'], addresses: [], complete: true },
      effects: { restart: false, downtime: false, dataLoss: false, irreversible: false, disconnect: false, warnings: ['Jellyfin restarts.'] },
      revision: 'r',
    },
    ...over,
  }) as AssistantAction;
const message = (parts: AssistantMessage['parts'], over: Partial<AssistantMessage> = {}): AssistantMessage => ({
  id: 'm1',
  role: 'assistant',
  at: 0,
  parts,
  state: 'done',
  ...over,
});
const chat = (messages: AssistantMessage[], onDecide = vi.fn(), problem?: string) =>
  render(
    <AskChat
      messages={messages}
      from={99}
      deciding={new Set()}
      problem={problem}
      nameOf={(app) => (app === 'home-assistant:store' ? 'Home Assistant' : undefined)}
      onDecide={onDecide}
    />,
    { wrapper },
  );

it('shows what was looked at with real names, and what was read on a press', async () => {
  chat([
    message([
      {
        type: 'tool',
        title: 'App logs',
        tool: 'get_app_logs',
        subject: { name: 'home-assistant', app: 'home-assistant:store' },
        read: 'No space left',
      },
      { type: 'tool', title: 'Server status', tool: 'get_server' },
    ]),
  ]);
  const tile = screen.getByRole('button', { name: 'Home Assistant log, App logs' });
  expect(screen.queryByText('No space left')).toBeNull();
  await userEvent.click(tile);
  expect(screen.getByText('No space left')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Server status' }) as HTMLButtonElement).disabled).toBe(true);
  expect(document.body.textContent).not.toContain('Read:');
});

it('asks with the old and the new value and passes on the decision', async () => {
  const decide = vi.fn();
  chat([message([action()])], decide);
  const card = within(screen.getByRole('region', { name: /Change Jellyfin/ }));
  expect(card.getByText('Never')).toBeTruthy();
  expect(card.getByText('Daily')).toBeTruthy();
  await userEvent.click(card.getByRole('button', { name: 'Decline: Change Jellyfin' }));
  await userEvent.click(card.getByRole('button', { name: 'Allow: Change Jellyfin' }));
  expect(decide.mock.calls.map(([, confirm]) => confirm)).toEqual([false, true]);
});

it.each([
  ['failed', 'The disk is full.'],
  ['declined', 'Declined. Nothing was changed.'],
  ['unsure', 'Orbis cannot tell how this ended. Check it before you try again.'],
] as const)('says how a %s request ended and offers no decision', (state, words) => {
  chat([message([action({ state, result: state === 'failed' ? words : undefined })])]);
  expect(document.body.textContent).toContain(words);
  expect(screen.queryByRole('button', { name: /Allow/ })).toBeNull();
});

it('keeps what was written when an answer breaks off, and says why', () => {
  chat([message([{ type: 'text', text: 'It stopped because' }], { state: 'failed', problem: 'Claude Code has reached the limit of its plan.' })]);
  expect(document.body.textContent).toContain('It stopped because');
  expect(screen.getByRole('alert').textContent).toContain('reached the limit');
});

const picker = (choice = usableChoice([claude, codex], [{ program: 'claude:1', model: 'opus', effort: 'high' }])) => {
  const choose = vi.fn();
  const favour = vi.fn();
  const close = vi.fn();
  if (!choice) throw new Error('No model');
  render(
    <AskModels
      programs={[claude, codex]}
      choice={choice}
      favourites={[{ program: 'codex:1', model: 'astra' }]}
      open
      byKey
      button={{ current: null }}
      onChoose={choose}
      onFavourite={favour}
      onClose={close}
      onGone={vi.fn()}
    />,
  );
  return { choose, favour, close };
};

it('picks a model with the keyboard and drops an effort that it does not have', async () => {
  const { choose, close } = picker();
  expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Search models' }));
  await userEvent.keyboard('{ArrowDown}{Enter}');
  expect(choose).toHaveBeenCalledWith({ program: 'claude:1', model: 'haiku', effort: 'default' });
  expect(close).toHaveBeenCalledTimes(1);
});

it('searches in every provider, lists favourites and changes them', async () => {
  const { choose, favour } = picker();
  await userEvent.click(screen.getByRole('tab', { name: 'Favourites' }));
  expect(screen.getAllByRole('option')).toHaveLength(1);
  await userEvent.click(screen.getByRole('button', { name: 'Astra is a favourite' }));
  expect(favour).toHaveBeenCalledWith({ program: 'codex:1', model: 'astra', favourite: false });
  await userEvent.type(screen.getByRole('combobox', { name: 'Search models' }), 'code{Enter}');
  expect(screen.getAllByRole('option').map((one) => one.textContent)).toEqual(['OpusClaude Code', 'HaikuClaude Code', 'AstraCodex']);
  expect(choose).toHaveBeenCalledWith({ program: 'claude:1', model: 'opus', effort: 'high' });
});

it('offers only the efforts of the chosen model', async () => {
  const { choose } = picker();
  expect(screen.getAllByRole('radio').map((one) => one.textContent)).toEqual(['Low', 'High']);
  await userEvent.click(screen.getByRole('radio', { name: 'Low' }));
  expect(choose).toHaveBeenCalledWith({ program: 'claude:1', model: 'opus', effort: 'low' });
});

it('keeps the choice of each person and never uses what is not offered any more', () => {
  saveChoice(1, { program: 'codex:1', model: 'astra', effort: 'high' });
  expect(savedChoice(1)).toEqual({ program: 'codex:1', model: 'astra', effort: 'high' });
  expect(savedChoice(2)).toBeUndefined();
  localStorage.setItem('orbis-ask-choice:3', '{"program":1');
  expect(savedChoice(3)).toBeUndefined();
  expect(usableChoice([claude], [savedChoice(1), undefined])).toMatchObject({
    program: { id: 'claude:1' },
    model: { id: 'opus' },
    effort: 'default',
  });
  expect(usableChoice([], [savedChoice(1)])).toBeUndefined();
});

const jellyfin = {
  key: 'jellyfin:store',
  urn: 'jellyfin:store' as const,
  name: 'Jellyfin',
  status: 'running',
  detail: '',
  icon: null,
  path: '/apps/store/jellyfin',
};
const task = (status: string, error?: string) => ({ tasks: [{ id: 't1', appUrn: 'jellyfin:store', action: 'restart', status, error }] });
const doer = (review = vi.fn()) => renderHook(() => useAskDoing(review), { wrapper }).result;

it('asks before a restart, then reports the end of the real task', async () => {
  api.restartApp.mockResolvedValue({ data: { requestId: 't1' } });
  history.mockResolvedValueOnce(task('running')).mockResolvedValue(task('succeeded'));
  const result = doer();
  act(() => result.current.begin({ verb: 'restart', apps: [jellyfin] }));
  expect(result.current.doing).toMatchObject({ stage: 'asking', label: 'Restart Jellyfin?' });
  expect(api.restartApp).not.toHaveBeenCalled();
  act(() => result.current.confirm());
  await waitFor(() => expect(result.current.doing?.stage).toBe('working'));
  await waitFor(() => expect(result.current.doing).toMatchObject({ stage: 'done', label: 'Jellyfin is running again' }), { timeout: 4000 });
});

it('does nothing when the question is refused', () => {
  const result = doer();
  act(() => result.current.begin({ verb: 'stop', apps: [jellyfin] }));
  act(() => result.current.clear());
  expect(result.current.doing).toBeUndefined();
  expect(api.stopApp).not.toHaveBeenCalled();
});

it('shows the real reason of a refused request and of a failed task', async () => {
  api.startApp.mockRejectedValueOnce(new Error('The disk is full.')).mockResolvedValue({ data: { requestId: 't1' } });
  history.mockResolvedValue(task('failed', 'Port 8096 is in use.'));
  const result = doer();
  act(() => result.current.begin({ verb: 'start', apps: [jellyfin] }));
  await waitFor(() => expect(result.current.doing).toMatchObject({ stage: 'failed', detail: 'The disk is full.' }));
  act(() => result.current.begin({ verb: 'start', apps: [jellyfin] }));
  await waitFor(() => expect(result.current.doing).toMatchObject({ stage: 'failed', detail: 'Port 8096 is in use.' }), { timeout: 4000 });
});

it('never claims a result that Orbis does not know', async () => {
  api.startApp.mockResolvedValue({ data: { requestId: 't1' } });
  history.mockResolvedValue(task('unconfirmed'));
  const result = doer();
  act(() => result.current.begin({ verb: 'start', apps: [jellyfin] }));
  await waitFor(() => expect(result.current.doing?.stage).toBe('unsure'), { timeout: 4000 });
});

it('leaves an update that wants more access to its review', async () => {
  api.getAppComposeDiff.mockResolvedValue({ data: { accessReview: {} } });
  const review = vi.fn();
  const result = doer(review);
  act(() => result.current.begin({ verb: 'update', apps: [jellyfin] }));
  act(() => result.current.confirm());
  await waitFor(() => expect(review).toHaveBeenCalledWith('/apps/store/jellyfin/update'));
  expect(api.updateApp).not.toHaveBeenCalled();
});
