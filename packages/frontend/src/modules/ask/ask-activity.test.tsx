import type { AssistantAction, AssistantLook, AssistantMessage } from '@runtipi/common/schemas/assistant';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { currentStep, Looks, Now } from './ask-activity';

vi.mock('@/components/app-logo/app-logo', () => ({ AppLogo: () => null }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const command = (why: string, code: string, exit: number, output: string, more: Partial<AssistantAction> = {}): AssistantAction => ({
  type: 'action',
  id: code,
  title: 'Inspect server',
  details: [
    { label: 'Command', value: code },
    { label: 'Why', value: why },
  ],
  destructive: false,
  state: exit ? 'failed' : 'done',
  at: 0,
  isAutomatic: true,
  code,
  took: 8400,
  result: JSON.stringify({ exit, output, cut: false }),
  approval: {
    tool: 'run_on_server',
    target: { kind: 'app', id: 'server', name: 'server' },
    changes: [],
    access: { network: [], folders: [], addresses: [], complete: true },
    effects: { restart: false, downtime: false, dataLoss: false, irreversible: false, disconnect: false, warnings: [] },
    revision: 'r',
  },
  ...more,
});
const log: AssistantLook = {
  type: 'tool',
  tool: 'get_app_logs',
  title: 'App logs',
  subject: { name: 'jellyfin', app: 'jellyfin:store' },
  read: 'all fine',
};
const steps = [
  command('See which folders use the most space.', 'du -xhd1 /', 0, '24G /var/lib'),
  log,
  command('Check the snapshots', 'btrfs subvolume list /', 1, 'Operation not permitted'),
  command('Read how full the disk is', 'btrfs filesystem usage /', 0, 'Used: 786 GB', { took: 95 }),
];
const nameOf = () => 'Jellyfin';

it('puts steps into one line that says what failed, and shows what each of them did on a press', async () => {
  const user = userEvent.setup();
  render(<Looks looks={steps} nameOf={nameOf} />);
  expect(screen.getAllByRole('button').map((one) => one.textContent)).toEqual(['4 steps, 1 failed17 s']);
  await user.click(screen.getByRole('button', { name: /^4 steps, 1 failed/ }));
  const details = within(screen.getByRole('region', { name: 'Details' }));
  expect(details.getAllByRole('button').map((one) => one.textContent)).toEqual([
    'See which folders use the most spacedu -xhd1 /, done8.4 s',
    'Jellyfin log',
    'Check the snapshotsbtrfs subvolume list /, failed8.4 s',
    'Read how full the disk isbtrfs filesystem usage /, done0.1 s',
  ]);
  expect(details.queryByText('24G /var/lib')).toBeNull();
  await user.click(details.getByRole('button', { name: /See which/ }));
  expect(details.getByText('24G /var/lib')).toBeVisible();
  await user.click(details.getByRole('button', { name: /snapshots/ }));
  expect(details.getByText('Operation not permitted')).toBeVisible();
  expect(details.getByText(/Exit status 1/)).toBeVisible();
});

it('opens a single step at once, and keeps the open list while the answer goes on', async () => {
  const { rerender } = render(<Looks looks={[log]} nameOf={nameOf} />);
  await userEvent.click(screen.getByRole('button', { name: 'Jellyfin log' }));
  expect(screen.getByText('all fine')).toBeVisible();
  rerender(<Looks looks={[log, { type: 'tool', tool: 'get_server', title: 'Server status' }]} nameOf={nameOf} />);
  expect(screen.getByRole('button', { name: 'Jellyfin log, Server status' })).toHaveAttribute('aria-expanded', 'true');
});

it('takes only the same command for a retry, and keeps the failed try with its error', async () => {
  const user = userEvent.setup();
  const failed = command('Check the disk', 'df -h /data', 1, 'No such file');
  const other = command('Check the disk', 'df -h /', 0, '12 GB');
  const { container, rerender } = render(<Looks looks={[failed, other]} />);
  const warning = () => container.querySelector('.ask-trail-line svg[data-bad]');
  expect(warning()).not.toBeNull();
  rerender(<Looks looks={[failed, other, command('Look again', 'df -h /data', 0, '3 GB', { id: 'again' })]} />);
  expect(warning()).toBeNull();
  await user.click(screen.getByRole('button', { name: /^3 commands, 1 failed/ }));
  await user.click(screen.getByRole('button', { name: /data ?, failed/ }));
  expect(screen.getByText(/No such file\s+Exit status 1/)).toBeVisible();
});

it('keeps an open result and the focus in it when the next reading arrives', async () => {
  const { rerender } = render(<Looks looks={[log]} nameOf={nameOf} />);
  await userEvent.click(screen.getByRole('button', { name: 'Jellyfin log' }));
  const result = screen.getByText('all fine');
  result.focus();
  rerender(<Looks looks={[log, { type: 'tool', tool: 'get_server', title: 'Server status', read: 'up' }]} nameOf={nameOf} />);
  expect(result).toBeVisible();
  expect(result).toHaveFocus();
  expect(screen.getByRole('button', { name: 'Jellyfin log' })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('button', { name: 'Server status' })).toHaveAttribute('aria-expanded', 'false');
});

it.each([
  ['done', 'done'],
  ['failed', 'failed'],
  ['declined', 'declined'],
  ['unsure', 'not sure'],
] as const)('names how a single step ended: %s', async (state, words) => {
  const step = command('Check the disk', 'df -h /', 0, '12 GB', { state });
  render(<Looks looks={[step]} />);
  await userEvent.click(screen.getByRole('button', { name: `Check the disk, ${words}` }));
  const details = screen.getByRole('region', { name: 'Details' });
  expect(details).toHaveTextContent(`Check the disk, ${words}`);
  if (state !== 'failed') expect(details).not.toHaveTextContent(/failed/i);
  cleanup();
  render(<Looks looks={[step, command('Look around', 'ls', 0, 'x')]} />);
  expect(screen.getByRole('button')).toHaveTextContent(new RegExp(`^2 commands${['failed', 'unsure'].includes(state) ? `, 1 ${words}` : ''}17 s$`));
});

it('says what is done now in the words of the assistant, long enough to be read', () => {
  vi.useFakeTimers();
  const answer = (over: Partial<AssistantMessage>): AssistantMessage => ({ id: 'm', role: 'assistant', at: 0, parts: [], state: 'running', ...over });
  expect(currentStep(answer({}))).toBeUndefined();
  expect(currentStep(answer({ now: { tool: 'get_server', title: 'Server status' } }))).toBe('Reading server status');
  expect(currentStep(answer({ now: log }), nameOf)).toBe('Reading Jellyfin log');
  const running = command('Check the snapshots.', 'btrfs subvolume list /', 0, '', { state: 'running', result: undefined });
  expect(currentStep(answer({ parts: [running] }))).toBe('Check the snapshots');
  const { rerender } = render(<Now />);
  rerender(<Now step="Reading server status" />);
  act(() => vi.advanceTimersByTime(700));
  expect(screen.getByText('Reading server status')).toBeVisible();
  rerender(<Now step="Check the snapshots" />);
  act(() => vi.advanceTimersByTime(300));
  expect(screen.getByText('Reading server status')).toBeVisible();
  act(() => vi.advanceTimersByTime(500));
  expect(screen.getByText('Check the snapshots')).toBeVisible();
});

it('glides from where it stood when a finished step pushes the line down', () => {
  let resized = () => {};
  let top = 69;
  const animate = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(() => top);
  Element.prototype.animate = animate;
  try {
    render(<Now step="Reading disks" />);
    resized();
    expect(animate).not.toHaveBeenCalled();
    top = 115;
    resized();
    expect(animate).toHaveBeenCalledExactlyOnceWith({ translate: ['0 -46px', '0 0'] }, expect.anything());
    document.documentElement.dataset.orbisMotion = 'reduced';
    top = 161;
    resized();
    expect(animate).toHaveBeenCalledOnce();
  } finally {
    delete document.documentElement.dataset.orbisMotion;
    Reflect.deleteProperty(Element.prototype, 'animate');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('has a sign of its own instead of the mark, and themes keep theirs', () => {
  const { container, unmount } = render(<Now step="Reading disks" />);
  expect(container.querySelector('[part="chat.note"]')).toHaveTextContent('Reading disks');
  expect(container.querySelector('.ask-mark')).toBeNull();
  unmount();
  document.documentElement.dataset.orbisTheme = 'orbis-xp';
  const themed = render(<Now step="Reading disks" />);
  expect(themed.container.querySelector('[part="chat.note"] .ask-mark')).not.toBeNull();
  delete document.documentElement.dataset.orbisTheme;
});

it('goes along with a card that folds above it, and glides only for what is new', () => {
  const watchers: (() => void)[] = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(told: () => void) {
        watchers.push(told);
      }
      observe() {}
      disconnect() {}
    },
  );
  const glide = vi.fn();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const place = { top: 300, card: 190 };
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(() => place.top);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => place.card);
  HTMLElement.prototype.animate = glide;
  render(
    <article>
      <div data-grow="" />
      <Now />
    </article>,
  );
  glide.mockClear();
  place.card = 120;
  place.top = 230;
  for (const told of watchers) told();
  expect(glide).not.toHaveBeenCalled();
  place.top = 270;
  for (const told of watchers) told();
  expect(glide).toHaveBeenCalledOnce();
  Reflect.deleteProperty(HTMLElement.prototype, 'animate');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
