import type { AssistantAction, AssistantLook, AssistantMessage } from '@runtipi/common/schemas/assistant';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { currentStep, Looks } from './ask-activity';
import { Now } from './ask-now';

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

it('puts steps of the same kind into one line and shows what each of them did on a press', async () => {
  const user = userEvent.setup();
  render(<Looks looks={steps} nameOf={nameOf} />);
  expect(screen.getAllByRole('button').map((one) => one.textContent)).toEqual(['3 commands, 1 failed', 'Jellyfin log']);
  await user.click(screen.getByRole('button', { name: '3 commands, 1 failed' }));
  const details = within(screen.getByRole('region', { name: 'Details' }));
  expect(details.getAllByRole('button').map((one) => one.textContent)).toEqual([
    'See which folders use the most spacedu -xhd1 /, done8.4 s',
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
  const warning = () => container.querySelector('.ask-looks > div svg[data-bad]');
  expect(warning()).not.toBeNull();
  rerender(<Looks looks={[failed, other, command('Look again', 'df -h /data', 0, '3 GB', { id: 'again' })]} />);
  expect(warning()).toBeNull();
  await user.click(screen.getByRole('button', { name: '3 commands, 1 failed' }));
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
  expect(screen.getByRole('button')).toHaveTextContent(new RegExp(`^2 commands${['failed', 'unsure'].includes(state) ? `, 1 ${words}` : ''}$`));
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

it('changes only the letters that differ and is read as one sentence', () => {
  vi.useFakeTimers();
  const { container, rerender } = render(<Now step="Reading disks" />);
  const letters = () => [...container.querySelectorAll('[data-letter]:has(> span)')];
  const before = letters();
  rerender(<Now step="Reading Jellyfin log" />);
  act(() => vi.advanceTimersByTime(700));
  expect(screen.getByText('Reading Jellyfin log')).toBeVisible();
  expect(letters().slice(0, 8)).toEqual(before.slice(0, 8));
  expect(letters().every((letter, index) => index < 8 === (letter === before[index]))).toBe(true);
  expect(
    letters()
      .map((letter) => letter.textContent)
      .join(''),
  ).toBe('Reading Jellyfin log');
});
