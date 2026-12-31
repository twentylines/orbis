import type { AssistantAction, AssistantChoice, AssistantMessage, AssistantProgram } from '@runtipi/common/schemas/assistant';
import { readAnswerView } from '@runtipi/common/schemas/theme/answer-view';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps, ReactNode } from 'react';
import { errorQuestion } from '@/components/error-details/error-question';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AskChat } from './ask-chat';
import { moved, saveChoice, savedChoice, savedOffer, saveOffer, usableChoice } from './ask-models';
import { AskModels } from './ask-picker';
import { resetOf } from './ask-usage';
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
const request = vi.hoisted(() => vi.fn());
const history = vi.hoisted(() => vi.fn());
const sure = vi.hoisted(() => vi.fn(async (_question: unknown) => true));
vi.mock('@/api-client', () => api);
vi.mock('../themes/loader/plain-question', () => ({ sureInAnyTheme: sure }));
vi.mock('@/lib/dashboard-json', () => ({ readJson: history, requestJson: request }));
vi.mock('@/desktop/tasks-validators', () => ({ isTaskHistory: () => true }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: true }, userSettings: {} }) }));
const session = new AbortController();
vi.mock('@/context/user-context', () => ({ useUserContext: () => ({ sessionAbortSignal: session.signal }) }));
vi.mock('@/modules/widgets/template-actions', () => ({ useTemplateActions: () => ({ press: () => undefined, question: null }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { appearance: { timeFormat: '24h' } } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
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
const chat = (
  messages: AssistantMessage[],
  onDecide = vi.fn(),
  problem?: string,
  onAnswer = vi.fn(),
  reveal = vi.fn(),
  waiting: Partial<Pick<ComponentProps<typeof AskChat>, 'openerOf' | 'queued' | 'running' | 'onSend' | 'onSteer' | 'onReply' | 'onTakeBack'>> = {},
) =>
  render(
    <AskChat
      messages={messages}
      queued={[]}
      running={false}
      onSend={vi.fn()}
      onReply={vi.fn()}
      onTakeBack={vi.fn()}
      {...waiting}
      from={99}
      deciding={new Set()}
      problem={problem}
      nameOf={(app) => (app === 'home-assistant:store' ? 'Home Assistant' : undefined)}
      openerOf={waiting.openerOf ?? (() => undefined)}
      onPage={vi.fn()}
      onDecide={onDecide}
      onClaim={vi.fn()}
      onAnswer={onAnswer}
      reveal={reveal}
    />,
    { wrapper },
  );

it('draws what the assistant made, and a button in it answers', async () => {
  const onReply = vi.fn();
  const { view } = readAnswerView({
    template: '<part name="value" value="{own.used}"/><part name="button" action="reply" target="Clean up Immich">Clean up</part>',
    data: { used: 212 },
  });
  if (!view) throw new Error('no view');
  chat([message([{ type: 'view', id: 'v1', title: 'Storage', view, at: 0 }])], undefined, undefined, undefined, undefined, { onReply });
  expect(screen.getByRole('region', { name: 'Storage' })).toHaveTextContent('212');
  await userEvent.click(screen.getByRole('button', { name: 'Clean up' }));
  expect(onReply).toHaveBeenCalledWith('Clean up Immich');
});

it('shows where the conversation was compacted, and what the AI still knows on a press', async () => {
  chat([
    message([
      { type: 'compaction', state: 'done', isAutomatic: true, before: 118_400, after: 12_100, summary: 'AdGuard Home runs on port 3053.', at: 0 },
      { type: 'text', text: 'Done.' },
    ]),
  ]);
  const line = screen.getByRole('button', { name: 'Conversation compacted, 118k to 12k' });
  expect(screen.queryByText('AdGuard Home runs on port 3053.')).toBeNull();
  await userEvent.click(line);
  expect(screen.getByRole('region', { name: 'What the AI still knows' })).toHaveTextContent('AdGuard Home runs on port 3053.');
});

it('says why a conversation could not be compacted, and shows one sign while it is', () => {
  const { unmount } = chat([message([{ type: 'compaction', state: 'failed', isAutomatic: false, problem: 'Your limit is used up.', at: 0 }])]);
  expect(screen.getByText('The conversation could not be compacted. Your limit is used up.')).toBeInTheDocument();
  unmount();
  chat([message([{ type: 'compaction', state: 'running', isAutomatic: false, at: 0 }], { state: 'running' })]);
  expect(screen.getByText('Compacting the conversation')).toBeInTheDocument();
  expect(screen.queryByText('Thinking')).toBeNull();
});

it('keeps a question that was written during an answer, and sends it only by itself while the answer runs', async () => {
  const [onSend, onTakeBack] = [vi.fn(), vi.fn()];
  const queued = [{ id: 'q1', text: 'And Immich?', at: 0 }];
  const { unmount } = chat([message([], { state: 'running' })], undefined, undefined, undefined, undefined, { queued, running: true });
  expect(screen.getByText('ASK_QUEUED')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /SEND|STEER/ })).toBeNull();
  unmount();
  chat([message([], { state: 'stopped' })], undefined, undefined, undefined, undefined, { queued, onSend, onTakeBack });
  await userEvent.click(await screen.findByRole('button', { name: 'ASK_QUEUED_SEND: And Immich?' }, { timeout: 4000 }));
  await userEvent.click(screen.getByRole('button', { name: 'ASK_QUEUED_REMOVE: And Immich?' }));
  expect(onSend).toHaveBeenCalledWith(queued[0]);
  expect(onTakeBack).toHaveBeenCalledWith(queued[0]);
});

it('offers to steer only while the answer takes something in, and moves the question once it was read', async () => {
  const onSteer = vi.fn();
  const queued = ['And Immich?', 'And Jellyfin?'].map((text, index) => ({ id: `w${index}`, text, at: 0 }));
  const first = message([], { state: 'running' });
  const asked = (text: string): AssistantMessage => ({ id: 'q9', role: 'person', at: 0, parts: [{ type: 'text', text }] });
  const show = (messages: AssistantMessage[], waiting: typeof queued, steer?: typeof onSteer) => (
    <AskChat
      {...{ messages, queued: waiting, onSteer: steer, running: true, from: 99, deciding: new Set<string>() }}
      {...{ nameOf: () => undefined, openerOf: () => undefined, onPage: vi.fn(), onDecide: vi.fn(), onClaim: vi.fn(), onAnswer: vi.fn() }}
      {...{ onSend: vi.fn(), onReply: vi.fn(), onTakeBack: vi.fn(), reveal: vi.fn() }}
    />
  );
  const { rerender } = render(show([first], queued), { wrapper });
  expect(screen.queryByRole('button', { name: /STEER/ })).toBeNull();
  rerender(show([first], queued, onSteer));
  await userEvent.click(screen.getByRole('button', { name: 'ASK_QUEUED_STEER: And Jellyfin?' }));
  expect(onSteer).toHaveBeenCalledWith(queued[1]);
  const after = [{ ...first, state: 'done' as const }, asked('And Jellyfin?'), message([], { id: 'a9', state: 'running' })];
  rerender(show(after, queued.slice(0, 1), onSteer));
  expect(screen.getByText('And Jellyfin?').dataset.moves).toBe('joins');
  expect(screen.getByText('And Immich?').dataset.moves).toBe('follows');
  expect(screen.queryByRole('button', { name: 'ASK_QUEUED_STEER: And Jellyfin?' })).toBeNull();
});

it('folds the raw text of an error that was handed over', () => {
  chat([{ id: 'p1', role: 'person', at: 0, parts: [{ type: 'text', text: errorQuestion('exit code 1: port in use', 'Start Gitea') }] }]);
  expect(screen.getByText('Start Gitea failed')).toBeVisible();
  const line = screen.getByRole('button', { name: 'Start Gitea failed', expanded: false });
  expect(screen.getByRole('log')).not.toHaveTextContent('port in use');
  fireEvent.click(line);
  expect(line).toHaveTextContent('exit code 1: port in use');
  expect(screen.getByRole('log')).not.toHaveTextContent('```');
});

it('gives the reason of a failed change in one sentence, and steps back once it worked', async () => {
  const failed = action({ id: 'f1', title: 'Change the menu', state: 'failed', result: 'Nothing was saved.\napps["a:b"].width must be removed' });
  const { unmount } = chat([message([failed])]);
  expect(screen.getByText('Nothing was saved.')).toBeVisible();
  expect(within(screen.getByRole('region', { name: 'Error' })).getByRole('button', { expanded: false })).toBeVisible();
  unmount();
  chat([message([failed, action({ id: 'f2', title: 'Change the menu', state: 'done' })])]);
  expect(screen.queryByText('Nothing was saved.')).toBeNull();
  expect(screen.getByText('Change the menu: this did not work the first time')).toBeVisible();
});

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
  const tile = screen.getByRole('button', { name: 'Home Assistant log, Server status' });
  expect(screen.queryByText('No space left')).toBeNull();
  await userEvent.click(tile);
  await userEvent.click(screen.getByRole('button', { name: 'Home Assistant log' }));
  expect(screen.getByText('No space left')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Server status' })).toBeNull();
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
  ['declined', 'Declined'],
  ['unsure', 'Orbis cannot tell how this ended. Check Jellyfin before you try again.'],
  ['expired', 'Nothing was changed. Ask for it again.'],
] as const)('says how a %s request ended and offers no decision', (state, words) => {
  chat([message([action({ state, result: state === 'failed' ? words : undefined })])]);
  expect(document.body.textContent).toContain(words);
  expect(screen.queryByRole('button', { name: /Allow/ })).toBeNull();
});

it('marks the old value as gone and the new one as coming, and keeps both in the finished card', async () => {
  const { container, unmount } = chat([message([action()])]);
  const row = () => container.querySelector('.ask-diff');
  expect(row()?.querySelector('del')).toHaveTextContent('Never');
  expect(row()?.querySelector('ins')).toHaveTextContent('Daily');
  expect(row()).toHaveTextContent('Clean upNever to Daily');
  unmount();
  const done = chat([message([action({ state: 'done' })])]);
  expect(done.container.querySelector('.ask-diff')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'What changed: Change Jellyfin', expanded: false }));
  expect(done.container.querySelector('.ask-diff del')).toHaveTextContent('Never');
  expect(done.container.querySelector('.ask-diff ins')).toHaveTextContent('Daily');
});

it('says nothing about changes that were declined or did not work', () => {
  chat([message([action({ state: 'declined' }), action({ id: 'a2', title: 'Restart', state: 'failed' })])]);
  expect(screen.queryByRole('button', { name: /^What changed/ })).toBeNull();
});

it('shortens the usual warnings and leaves none out, also beside the choice to always allow it', () => {
  const card = action({ similar: 'changes to Jellyfin' });
  const rare = [
    'You may lose the connection. Reopen this conversation when Orbis returns.',
    'Devices using this app for DNS lose name lookups until it starts again.',
    'Orbis could not verify all network and folder access.',
  ];
  if (card.approval)
    card.approval.effects = {
      restart: true,
      downtime: true,
      dataLoss: true,
      irreversible: true,
      disconnect: true,
      warnings: ['Jellyfin is not available for a moment.', ...rare, 'Data will be deleted or replaced.', 'Orbis cannot undo this automatically.'],
    };
  chat([message([card])]);
  const words = screen.getByRole('region', { name: 'Change Jellyfin' });
  expect(words).toHaveTextContent('Restarts Jellyfin.');
  expect(words).toHaveTextContent('Deletes or replaces data. Cannot be undone.');
  for (const one of rare) expect(words).toHaveTextContent(one);
  expect(screen.getByRole('checkbox', { name: /Always allow changes to Jellyfin/ })).toBeVisible();
});

it('asks once more outside of an unreviewed theme before a serious change', async () => {
  const onDecide = vi.fn();
  const card = action({ isSerious: true });
  chat([message([card])], onDecide);
  sure.mockResolvedValueOnce(false);
  await userEvent.click(screen.getByRole('button', { name: 'Allow: Change Jellyfin' }));
  expect(sure).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'Change Jellyfin', facts: [{ label: 'Clean up', value: 'Daily' }], warnings: ['Jellyfin restarts.'] }),
  );
  expect(onDecide).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Allow: Change Jellyfin' }));
  await waitFor(() => expect(onDecide).toHaveBeenCalledExactlyOnceWith(card, true, false));
});

it('adds no line below a finished drawing, which would leave a jump behind when the answer ends', () => {
  const { view } = readAnswerView({ template: '<part name="value" value="{own.free}"/>', data: { free: 38 } });
  if (!view) throw new Error('no view');
  const parts = [
    { type: 'text' as const, text: 'It is free again.' },
    { type: 'view' as const, id: 'v1', title: 'Storage', view, at: 0 },
  ];
  const lines = (state: AssistantMessage['state']) => {
    const { container, unmount } = chat([message(parts, { state })]);
    const names = [...container.querySelectorAll('.ask-chat > article > *')].map(({ className }) => className);
    unmount();
    return names;
  };
  expect(lines('running')).toEqual(lines('done'));
  expect(lines('done')).toHaveLength(2);
});

it('keeps what was written when an answer breaks off, and says why', () => {
  chat([message([{ type: 'text', text: 'It stopped because' }], { state: 'failed', problem: 'Claude Code has reached the limit of its plan.' })]);
  expect(document.body.textContent).toContain('It stopped because');
  expect(screen.getByRole('alert').textContent).toContain('reached the limit');
});

const picker = (
  choice = usableChoice([claude, codex], [{ program: 'claude:1', model: 'opus', effort: 'high' }]),
  paired = false,
  preferred?: AssistantChoice,
) => {
  const choose = vi.fn();
  const favour = vi.fn();
  const close = vi.fn();
  const mode = vi.fn();
  const prefer = vi.fn();
  if (!choice) throw new Error('No model');
  render(
    <AskModels
      programs={[claude, codex]}
      choice={choice}
      mode="ask"
      allowsFull={false}
      allowsUnattended={false}
      paired={paired}
      onMode={mode}
      preferred={preferred}
      onPrefer={prefer}
      favourites={[{ program: 'codex:1', model: 'astra' }]}
      open
      byKey
      button={{ current: null }}
      onChoose={choose}
      onFavourite={favour}
      onClose={close}
      onGone={vi.fn()}
    />,
    { wrapper },
  );
  return { choose, favour, close, mode, prefer };
};

it('shows what is left of the plan of the program in view, and of a model with a limit of its own', async () => {
  const at = Math.floor(Date.now() / 1000);
  const plans: Record<string, object[]> = {
    'claude:1': [
      { minutes: 300, left: 84.6, resetsAt: at + 9_000 },
      { minutes: 300, left: 2, resetsAt: at - 1 },
      { minutes: 10_080, left: 70, resetsAt: at + 200_000 },
      { minutes: 10_080, left: 41, resetsAt: at + 200_000, model: 'Opus' },
      { minutes: 10_080, left: 3, resetsAt: at + 200_000, model: 'Fable' },
    ],
    'codex:1': [],
  };
  history.mockImplementation(async (url: string) => ({ limits: plans[decodeURIComponent(url.split('/').at(-1) ?? '')] }));
  picker();
  const usage = screen.getByRole('region', { name: 'Claude Code usage' });
  expect(usage.getAttribute('aria-busy')).toBe('true');
  await waitFor(() => expect(usage.textContent).toMatch(/^5 hours84% leftResets .+Week, Opus41% leftResets /));
  await userEvent.click(screen.getByRole('tab', { name: 'Codex' }));
  expect(screen.queryByRole('region')).toBeNull();
});

it('offers the speeds of the plan and keeps one only for a model that has it', async () => {
  const speeds = [{ id: 'priority', name: 'Fast', about: '2x speed, increased usage' }];
  const fast = program('codex:1', 'Codex', [
    { id: 'astra', name: 'Astra', efforts: ['high'], speeds },
    { id: 'old', name: 'Old', efforts: ['high'] },
  ]);
  const wish = { program: 'codex:1', model: 'astra', effort: 'high' };
  const { choose } = picker(usableChoice([fast], [wish]));
  await userEvent.click(screen.getByRole('radio', { name: 'Fast' }));
  expect(choose).toHaveBeenLastCalledWith({ ...wish, speed: 'priority' });
  cleanup();
  const now = usableChoice([fast], [{ ...wish, speed: 'priority' }]);
  picker(now);
  expect(screen.getByRole('radio', { name: 'Fast' }).getAttribute('aria-checked')).toBe('true');
  expect(document.body.textContent).toContain('2x speed, increased usage');
  const [astra, old] = fast.models ?? [];
  if (!now || !astra || !old) throw new Error('No model');
  expect(moved(now, fast, old)).toEqual({ ...wish, model: 'old' });
  expect(moved(now, fast, astra)).toEqual({ ...wish, speed: 'priority' });
  expect(usableChoice([fast], [{ ...wish, speed: 'ultrafast' }])).not.toHaveProperty('speed');
  cleanup();
  picker();
  expect(screen.queryByRole('radiogroup', { name: 'Speed' })).toBeNull();
});

it('makes the model with its effort the default, and takes that back', async () => {
  const wish = { program: 'claude:1', model: 'opus', effort: 'high' };
  const { prefer } = picker();
  await userEvent.click(screen.getByRole('button', { name: 'Opus is the default', pressed: false }));
  expect(prefer).toHaveBeenLastCalledWith(wish);
  cleanup();
  const again = picker(undefined, false, wish);
  expect(screen.getByRole('option', { name: /Opus/ }).textContent).toContain('Default');
  await userEvent.click(screen.getByRole('button', { name: 'Opus is the default', pressed: true }));
  expect(again.prefer).toHaveBeenLastCalledWith(undefined);
});

it('names the day of a reset that is not today', () => {
  const now = new Date(2026, 11, 30, 13, 0).getTime();
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 5).getTime() / 1000;
  expect(resetOf(at(30, 16), now, true)).toBe('Resets 4:05 pm');
  expect(resetOf(at(33, 16), now, false)).toBe('Resets Sat 16:05');
  expect(resetOf(at(37, 16), now, false)).toBe('Resets 6 Jan');
});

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
  expect(
    within(screen.getByRole('radiogroup', { name: 'Effort' }))
      .getAllByRole('radio')
      .map((one) => one.textContent),
  ).toEqual(['Low', 'High']);
  await userEvent.click(screen.getByRole('radio', { name: 'Low' }));
  expect(choose).toHaveBeenCalledWith({ program: 'claude:1', model: 'opus', effort: 'low' });
});

it('stays open after a press on a model whose effort can be set beside it', async () => {
  const { choose, close } = picker();
  await userEvent.click(screen.getByRole('option', { name: /Opus/ }));
  expect(choose).toHaveBeenCalledWith({ program: 'claude:1', model: 'opus', effort: 'high' });
  expect(close).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('option', { name: /Haiku/ }));
  expect(close).toHaveBeenCalledTimes(1);
});

it('shows what may be changed only after a press', async () => {
  picker();
  const now = screen.getByRole('button', { name: 'Changes: Ask' });
  const more = () => screen.getByRole('radiogroup', { name: 'Changes', hidden: true }).closest('[inert]');
  expect(more()).not.toBeNull();
  await userEvent.click(now);
  expect(more()).toBeNull();
  await userEvent.click(screen.getByRole('radio', { name: 'Auto' }));
  expect(more()).not.toBeNull();
});

it('gives full access only after a second press that says what it means', async () => {
  const user = userEvent.setup();
  const { mode } = picker();
  await user.click(screen.getByRole('radio', { name: 'Full access' }));
  expect(mode).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('still ask you');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('alert').closest('[inert]')).not.toBeNull();
  await user.click(screen.getByRole('radio', { name: 'Full access' }));
  await user.click(screen.getByRole('button', { name: 'Allow full access' }));
  expect(mode).toHaveBeenCalledWith('full');
  await user.click(screen.getByRole('radio', { name: 'Auto' }));
  expect(mode).toHaveBeenLastCalledWith('auto');
});

it('offers unattended only with a paired server and warns before the first use', async () => {
  const user = userEvent.setup();
  picker();
  expect(screen.queryByRole('radio', { name: 'Unattended' })).toBeNull();
  cleanup();
  const { mode } = picker(undefined, true);
  await user.click(screen.getByRole('radio', { name: 'Unattended' }));
  expect(mode).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('on all your servers');
  await user.click(screen.getByRole('button', { name: 'Allow unattended' }));
  expect(mode).toHaveBeenCalledWith('unattended');
});

it('names the paired server on which something will happen', () => {
  chat([message([action({ title: 'Restart Jellyfin', server: { id: 's2', name: 'Hades' } })])]);
  expect(screen.getByRole('region', { name: 'On Hades · Restart Jellyfin' }).textContent).toContain('On Hades');
});

it('shows the plan, what ran without a question, and what the next step is', async () => {
  const user = userEvent.setup();
  chat([
    message(
      [
        {
          type: 'steps',
          steps: [
            { text: 'Install AdGuard Home', state: 'done' },
            { text: 'Set up the sign-in', state: 'doing' },
          ],
        },
        action({
          id: 'a2',
          title: 'Set up AdGuard Home',
          state: 'failed',
          isAutomatic: true,
          code: 'POST /control/install/configure',
          result: 'Port 53 is in use.',
        }),
      ],
      { state: 'running' },
    ),
  ]);
  expect(screen.getByRole('list', { name: 'Steps' }).textContent).toContain('Install AdGuard Home');
  expect(screen.queryByText('Thinking')).toBeNull();
  await user.click(screen.getByRole('button', { name: /^Set up AdGuard Home/ }));
  expect(screen.getByRole('region', { name: 'Details' }).textContent).toMatch(/install\/configure[\s\S]*Port 53 is in use/);
  expect(screen.queryByRole('button', { name: /^Allow/ })).toBeNull();
});

it('keeps showing an installation that outlives its answer, and marks where the plan stopped', () => {
  const steps = [
    { text: 'Look for updates', state: 'done' as const },
    { text: 'Install the apps', state: 'doing' as const },
  ];
  const install = (name: string, over: Partial<AssistantAction> = {}) =>
    action({ id: name, title: `Install ${name}`, state: 'running', isAutomatic: true, isTask: true, ...over });
  const parts: AssistantMessage['parts'] = [
    { type: 'steps', steps },
    install('Jellyfin', { progress: { id: 't', status: 'running', phase: 'downloading' } }),
    install('Immich'),
  ];
  const { container, unmount } = chat([message(parts, { state: 'running' })]);
  expect(container.querySelectorAll('.ask-spin')).toHaveLength(1);
  unmount();
  const ended = chat([message(parts)]);
  expect(screen.getByText('Install Jellyfin: downloading')).toBeVisible();
  expect(screen.getByText('Install Immich')).toBeVisible();
  expect(ended.container.querySelectorAll('.ask-spin')).toHaveLength(0);
  expect(within(screen.getByRole('list', { name: 'Steps' })).getByLabelText('Not finished').parentElement).toHaveTextContent('Install the apps');
});

it('does not take another change of the same app for a retry', () => {
  const failed = action({ id: 'f1', state: 'failed', result: 'The disk is full.' });
  const other = action({ id: 'f2', state: 'done' });
  if (other.approval) other.approval.changes = [{ label: 'Port', before: '80', after: '81' }];
  chat([message([failed, other])]);
  expect(screen.getByText('The disk is full.')).toBeVisible();
});

it('names an installation, shows the exact command and can allow similar ones', async () => {
  const user = userEvent.setup();
  const decide = vi.fn();
  const install = action({ title: 'Install AdGuard Home', code: 'adguard:store 0.107', similar: 'requests to AdGuard Home' });
  if (install.approval) install.approval.tool = 'install_app';
  chat([message([install], { state: 'running' })], decide);
  expect(screen.getByText('adguard:store 0.107')).toBeTruthy();
  await user.click(screen.getByRole('checkbox', { name: /Always allow requests to AdGuard Home/ }));
  await user.click(screen.getByRole('button', { name: 'Install: Install AdGuard Home' }));
  expect(decide).toHaveBeenCalledWith(install, true, true);
});

it('says which value of a mixed form the AI can read', () => {
  const fields = [
    { name: 'user', label: 'User name', isSecret: false },
    { name: 'password', label: 'Password', isSecret: true },
  ];
  chat([message([{ type: 'request', id: 'r2', title: 'Sign in to the VPN', fields, state: 'waiting', at: 0 }], { state: 'running' })]);
  expect(screen.getByText('The AI cannot see: Password. It can see the rest.')).toBeTruthy();
});

it('sends a private value once, empties the box and never writes it anywhere', async () => {
  const user = userEvent.setup();
  const answer = vi.fn(async () => undefined);
  const request = {
    type: 'request',
    id: 'r1',
    title: 'Password for the VPN',
    fields: [{ name: 'password', label: 'Password', isSecret: true }],
    state: 'waiting',
    at: 0,
  } as const;
  chat([message([{ ...request, fields: [...request.fields] }], { state: 'running' })], vi.fn(), undefined, answer);
  const box = screen.getByLabelText('Password') as HTMLInputElement;
  expect(box.type).toBe('password');
  await user.type(box, 'hunter2');
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  expect(answer).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1' }), { values: { password: 'hunter2' } });
  await waitFor(() => expect(box.value).toBe(''));
  expect(JSON.stringify({ ...localStorage })).not.toContain('hunter2');
});

it('answers a simple question with one press, and says why an answer was refused', async () => {
  const user = userEvent.setup();
  const answer = vi.fn(async () => {
    throw new Error('This question is no longer open.');
  });
  chat(
    [message([{ type: 'request', id: 'r2', title: 'Which folder?', options: [{ id: 'media', label: '/srv/media' }], state: 'waiting', at: 0 }])],
    vi.fn(),
    undefined,
    answer,
  );
  await user.click(screen.getByRole('button', { name: '/srv/media' }));
  expect(answer).toHaveBeenCalledWith(expect.anything(), { options: ['media'] });
  expect((await screen.findByRole('alert')).textContent).toContain('no longer open');
});

it('shows a saved password only on a press', async () => {
  const user = userEvent.setup();
  const reveal = vi.fn(async () => 'p4ss');
  chat([message([{ type: 'text', text: 'Sign in with {{secret:adguard-password}}.' }])], vi.fn(), undefined, vi.fn(), reveal);
  expect(document.body.textContent).not.toContain('{{');
  await user.click(screen.getByRole('button', { name: 'Show Adguard password' }));
  expect(reveal).toHaveBeenCalledWith('adguard-password');
  expect(await screen.findByText('p4ss')).toBeTruthy();
});

it('names what could be chosen last, and nothing from a broken note', () => {
  saveOffer(1, { enabled: true, program: null, programs: [claude, { ...claude, id: 'codex:1', state: 'signed-out' }], mode: 'auto' });
  expect(savedOffer(1)).toMatchObject({ programs: [{ id: 'claude:1' }], mode: 'auto' });
  expect(JSON.stringify({ ...localStorage })).not.toContain('one');
  saveOffer(1, { enabled: true, program: null, programs: [] });
  expect(savedOffer(1)?.programs).toHaveLength(1);
  localStorage.setItem('orbis-ask-offer:2', '{"programs":[{}]}');
  expect(savedOffer(2)).toBeUndefined();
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

it('opens an app only where it was installed', () => {
  const install = (over: Partial<AssistantAction>) => {
    const done = action({ state: 'done', subject: { name: 'Jellyfin', app: 'jellyfin:store' }, ...over });
    if (done.approval) done.approval.tool = 'install_app';
    return message([done]);
  };
  const openerOf = () => () => undefined;
  chat([install({ server: { id: 'two', name: 'Borealis' } })], undefined, undefined, undefined, undefined, { openerOf });
  expect(screen.queryByRole('button', { name: /^Open/ })).toBeNull();
  cleanup();
  chat([install({})], undefined, undefined, undefined, undefined, { openerOf });
  expect(screen.getByRole('button', { name: /^Open/ })).toBeTruthy();
});

it('says which apps were left out of an update of all, instead of waiting for ever', async () => {
  vi.useFakeTimers();
  try {
    history.mockResolvedValue({ tasks: [] });
    api.updateAllApps.mockResolvedValue({ data: { skipped: [] } });
    const result = doer();
    act(() => result.current.begin({ verb: 'update', apps: [jellyfin, { ...jellyfin, key: 'immich:store', urn: 'immich:store' }] }));
    act(() => result.current.confirm());
    await act(() => vi.advanceTimersByTimeAsync(500));
    const [done] = task('succeeded').tasks;
    history.mockResolvedValue({ tasks: [{ ...done, action: 'update' }] });
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(result.current.doing).toMatchObject({ stage: 'failed', detail: '1 of 2 apps were busy and not updated. Try again later.' });
  } finally {
    vi.useRealTimers();
  }
});

const party = readAnswerView({
  inputs: {
    guests: { kind: 'slider', label: 'Guests', min: 1, max: 10, value: 4 },
    room: { kind: 'choice', label: 'Room', options: ['Garden', 'Cellar', 'Attic'] },
    snacks: { kind: 'switch', label: 'Snacks', value: true },
    film: { kind: 'text', label: 'Film' },
    wishes: { kind: 'text', label: 'Wishes', optional: true },
  },
  computed: { cost: 'guests * (3 + snacks * 4)' },
  template:
    '<input name="guests"/><input name="room"/><input name="snacks"/><input name="film"/><input name="wishes"/><part name="value" value="{own.cost}" unit="€"/><part name="button" action="send">Plan it</part>',
}).view;
const invite = (id: string, onReply: (text: string) => Promise<boolean>) => {
  if (!party) throw new Error('no view');
  chat([message([{ type: 'view', id, title: 'Party', view: party, at: 1 }])], undefined, undefined, undefined, undefined, { onReply });
};

it('follows what the person sets, sends exactly that, and shows it afterwards', async () => {
  const user = userEvent.setup();
  const onReply = vi.fn().mockResolvedValue(true);
  invite('party-1', onReply);
  expect(screen.getByText('28')).toBeVisible();
  fireEvent.change(screen.getByRole('slider', { name: 'Guests' }), { target: { value: '6' } });
  expect(screen.getByText('42')).toBeVisible();
  await user.click(screen.getByRole('switch', { name: 'Snacks' }));
  expect(screen.getByText('18')).toBeVisible();

  await user.click(screen.getByRole('radio', { name: 'Garden' }));
  await user.keyboard('{ArrowLeft}');
  expect(screen.getByRole('radio', { name: 'Attic' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'Attic' })).toHaveFocus();

  await user.click(screen.getByRole('button', { name: 'Plan it' }));
  expect(onReply).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox', { name: 'Film' })).toHaveFocus();
  expect(screen.getByRole('textbox', { name: 'Film' })).toHaveAccessibleDescription('Fill this in.');

  await user.keyboard('Paddington');
  expect(screen.queryByRole('alert')).toBeNull();
  await user.keyboard('{Enter}');
  expect(onReply).toHaveBeenCalledExactlyOnceWith('Plan it\nGuests: 6\nRoom: Attic\nSnacks: No\nFilm: Paddington');
  expect(await screen.findByText('Sent')).toBeVisible();
  expect(screen.getByText('Paddington')).toBeVisible();
  expect(screen.queryByRole('textbox', { name: 'Film' })).toBeNull();
  expect(screen.queryByText('Wishes')).toBeNull();

  cleanup();
  invite('party-1', onReply);
  expect(screen.getByText('Sent')).toBeVisible();
  expect(screen.getByText('Attic')).toBeVisible();
});

it('lets the values be sent again when they did not arrive', async () => {
  const user = userEvent.setup();
  const onReply = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  invite('party-2', onReply);
  await user.type(screen.getByRole('textbox', { name: 'Film' }), 'Up');
  await user.click(screen.getByRole('button', { name: 'Plan it' }));
  expect(await screen.findByRole('textbox', { name: 'Film' })).toHaveValue('Up');
  await user.click(screen.getByRole('button', { name: 'Plan it' }));
  expect(await screen.findByText('Sent')).toBeVisible();
  expect(onReply).toHaveBeenCalledTimes(2);
});

it('keeps enabling root separate from running the exact command', async () => {
  history.mockResolvedValueOnce({ allowsRoot: false, enabled: true, programs: [] });
  request.mockResolvedValueOnce({ allowsRoot: true });
  const onDecide = vi.fn();
  const card = action({ title: 'Run as root', rootCommand: true, code: 'chmod 600 /etc/example' });
  if (card.approval) card.approval.tool = 'run_on_server';
  chat([message([card])], onDecide);
  expect(screen.getByText(card.code ?? '')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Run: Run as root' })).toBeNull();
  await userEvent.type(await screen.findByLabelText('Your password'), 'confirm');
  await userEvent.click(screen.getByRole('button', { name: 'Allow commands as root' }));
  expect(onDecide).not.toHaveBeenCalled();
  await userEvent.click(await screen.findByRole('button', { name: 'Run: Run as root' }));
  expect(onDecide).toHaveBeenCalledExactlyOnceWith(card, true, false);
});

it('opens the result of an approved repair with its saved copy, status and output', async () => {
  const repair = action({
    state: 'done',
    title: 'Repair server',
    code: 'echo hello >/etc/motd',
    details: [{ label: 'Why', value: 'Change the greeting.' }],
    result: JSON.stringify({ exit: 0, backup: '/var/lib/orbis/repairs/123.motd', output: 'first\nlast', cut: true }),
  });
  if (repair.approval) repair.approval.tool = 'run_on_server';
  chat([message([repair])]);
  expect(screen.queryByRole('region', { name: 'Details' })).toBeNull();
  const button = screen.getByRole('button', { name: 'Change the greeting, done' });
  await userEvent.click(button);
  const details = screen.getByRole('region', { name: 'Details' }).textContent;
  expect(details).toContain('echo hello >/etc/motd');
  expect(details).toContain('Saved copy at /var/lib/orbis/repairs/123.motd');
  expect(details).toContain('Some output was omitted.');
  expect(details).toContain('first\nlast');
  await userEvent.click(button);
  expect(screen.queryByRole('region', { name: 'Details' })).toBeNull();
});

it('shows at once why an approved command failed, with its real reason first', () => {
  const repair = action({
    state: 'failed',
    title: 'Repair server',
    code: 'systemctl restart nope',
    details: [{ label: 'Why', value: 'Restart the time service' }],
    result: JSON.stringify({ exit: 5, output: 'Unit nope.service not found.', cut: false }),
  });
  if (repair.approval) repair.approval.tool = 'run_on_server';
  chat([message([repair])]);
  expect(screen.getByRole('button', { name: 'Restart the time service, failed' })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getAllByText('Unit nope.service not found.')).toHaveLength(1);
  expect(screen.queryByText(/"exit"/)).toBeNull();
});

it('names the target first and never offers to enable local root for a paired command', async () => {
  const onDecide = vi.fn();
  const card = action({
    title: 'On Blue · Run as root',
    server: { id: 'blue', name: 'Blue' },
    rootCommand: true,
    code: 'date',
    details: [
      { label: 'Why', value: 'Check time' },
      { label: 'Changes', value: 'None' },
    ],
  });
  if (card.approval) card.approval.tool = 'run_on_server';
  chat([message([card])], onDecide);
  expect(screen.getByText('On Blue · Run as root')).toBeVisible();
  expect(screen.getByText('Check time')).toBeVisible();
  expect(screen.getByText('date')).toBeVisible();
  expect(screen.queryByLabelText('Your password')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Run: On Blue · Run as root' }));
  expect(onDecide).toHaveBeenCalledExactlyOnceWith(card, true, false);
});

it('fades what was asked while the card folds, and nothing of it can be pressed any more', async () => {
  const onDecide = vi.fn();
  const drawn = (state: AssistantAction['state']) => (
    <AskChat
      messages={[message([action({ state, similar: 'changing Jellyfin' })])]}
      queued={[]}
      running={false}
      from={99}
      deciding={new Set()}
      nameOf={() => undefined}
      openerOf={() => undefined}
      onSend={vi.fn()}
      onReply={vi.fn()}
      onTakeBack={vi.fn()}
      onPage={vi.fn()}
      onDecide={onDecide}
      onClaim={vi.fn()}
      onAnswer={vi.fn()}
      reveal={vi.fn()}
    />
  );
  const { container, rerender } = render(drawn('waiting'), { wrapper });
  expect(screen.getByRole('checkbox', { name: /Always allow/ })).toBeEnabled();
  rerender(drawn('done'));
  const leaving = container.querySelector('[data-leaves]');
  expect(leaving).toHaveTextContent('Daily');
  expect(leaving).toHaveAttribute('inert');
  expect(screen.queryByRole('button', { name: /Decline/ })).toBeNull();
  await waitFor(() => expect(container.querySelector('[data-leaves]')).toBeNull());
  expect(container.querySelector('.ask-permission-rest')).toBeEmptyDOMElement();
});
