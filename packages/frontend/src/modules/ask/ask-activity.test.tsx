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

it('puts steps of the same kind into one line and shows what each of them did on a press', async () => {
  const user = userEvent.setup();
  render(<Looks looks={steps} nameOf={nameOf} />);
  expect(screen.getAllByRole('button').map((one) => one.textContent)).toEqual(['3 commands, 1 failed', 'Jellyfin log']);
  await user.click(screen.getByRole('button', { name: '3 commands, 1 failed' }));
  const details = within(screen.getByRole('region', { name: 'Details' }));
  expect(details.getAllByRole('button').map((one) => one.textContent)).toEqual([
    'See which folders use the most spacedu -xhd1 /8.4 s',
    'Check the snapshotsbtrfs subvolume list /Failed8.4 s',
    'Read how full the disk isbtrfs filesystem usage /0.1 s',
  ]);
  expect(details.queryByText('24G /var/lib')).toBeNull();
  await user.click(details.getByRole('button', { name: /See which/ }));
  expect(details.getByText('24G /var/lib')).toBeVisible();
  await user.click(details.getByRole('button', { name: /snapshots/ }));
  expect(details.getByText('Operation not permitted')).toBeVisible();
  await user.click(details.getByRole('button', { name: 'Details' }));
  expect(details.getByText(/Exit status 1/)).toBeVisible();
});

it('opens a single step at once, and keeps the open list while the answer goes on', async () => {
  const { rerender } = render(<Looks looks={[log]} nameOf={nameOf} />);
  await userEvent.click(screen.getByRole('button', { name: 'Jellyfin log' }));
  expect(screen.getByText('all fine')).toBeVisible();
  rerender(<Looks looks={[log, { type: 'tool', tool: 'get_server', title: 'Server status' }]} nameOf={nameOf} />);
  expect(screen.getByRole('button', { name: 'Jellyfin log, Server status' })).toHaveAttribute('aria-expanded', 'true');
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
