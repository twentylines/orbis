import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AtlasMenu } from './atlas-menu';

const state = vi.hoisted(() => ({
  operator: true,
  power: undefined as 'orbis' | 'server' | undefined,
  selectedId: 'one',
  sure: vi.fn(async (_: unknown) => true),
  end: vi.fn(),
  select: vi.fn(),
  update: vi.fn(),
}));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: state.operator } }) }));
vi.mock('@/modules/themes/active-look', () => ({ useDecided: () => new Set() }));
vi.mock('@/modules/themes/loader/plain-question', () => ({ sureInAnyTheme: state.sure }));
vi.mock('@/modules/themes/session/end-orbis', async (original) => ({ ...(await original<object>()), endOrbis: state.end }));
vi.mock('../preferences', () => ({
  useDesktopPreferences: () => ({ preferences: { powerControl: state.power }, resolvedMode: 'dark', update: state.update }),
}));
vi.mock('../server-state', () => ({ useServerStates: (servers: unknown[]) => servers.map(() => ({ kind: 'online', label: 'Online' })) }));
vi.mock('../tailscale-control', () => ({ TailscaleAccessControl: () => null }));
vi.mock('../cluster', () => ({
  useCluster: () => ({
    data: {
      localId: 'one',
      servers: [
        { id: 'one', name: 'Atlas', local: true },
        { id: 'two', name: 'Harbor', local: false },
      ],
    },
    selectedId: state.selectedId,
    merged: false,
    select: state.select,
  }),
  useServerLabel: () => 'Atlas',
  useClusterConnection: () => ({ state: 'connected', label: '192.168.1.2', description: '' }),
}));
vi.mock('../motion-setting', () => ({ prefersReducedMotion: () => true }));

const calls = { onClose: vi.fn(), onGone: vi.fn(), onLogout: vi.fn(), onRack: vi.fn() };
const show = () => {
  const chip = document.createElement('button');
  document.body.append(chip);
  return render(<AtlasMenu chip={{ current: chip }} open leaving={false} {...calls} />);
};
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.assign(state, { operator: true, power: undefined, selectedId: 'one' });
  state.sure.mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

it.each([
  ['Suspend', 'Suspend Orbis?', 'suspend-orbis'],
  ['Restart', 'Restart Orbis?', 'restart-orbis'],
  ['Shut down', 'Shut down Orbis?', 'turn-off-orbis'],
])('asks before it does something about Orbis: %s', async (label, title, action) => {
  show();
  press(label);
  const question = screen.getByRole('alertdialog', { name: title });
  expect(state.end).not.toHaveBeenCalled();
  expect(question).toHaveTextContent('Your apps keep running.');
  if (label === 'Shut down') expect(question).toHaveTextContent('To start Orbis again, run orbis on the server.');
  await act(async () => fireEvent.click(question.querySelector('[data-yes]') as Element));
  expect(state.sure).toHaveBeenCalledWith(expect.objectContaining({ title, yes: label }));
  expect(state.end).toHaveBeenCalledWith(action, expect.any(Function));
});

it('does nothing when the question outside of a theme is declined', async () => {
  state.sure.mockResolvedValue(false);
  show();
  press('Shut down');
  await act(async () => fireEvent.click(document.querySelector('[data-yes]') as Element));
  expect(state.sure).toHaveBeenCalledOnce();
  expect(state.end).not.toHaveBeenCalled();
});

it('names the server that would restart, and what that means for the apps', () => {
  Object.assign(state, { power: 'server', selectedId: 'two' });
  show();
  press('Restart');
  expect(screen.getByRole('alertdialog', { name: 'Restart the server on Atlas?' })).toHaveTextContent('interrupts every app');
});

it('goes back from the question with Escape first, and closes with the next one', () => {
  show();
  press('Suspend');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(calls.onClose).not.toHaveBeenCalled();
  expect(document.querySelector('.atlas-question')).not.toHaveAttribute('data-open');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(calls.onClose).toHaveBeenCalledOnce();
});

it('leaves power to operators, and gives everybody the other servers, the colours and the way out', () => {
  state.operator = false;
  show();
  expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
  press('Harbor');
  expect(state.select).toHaveBeenCalledWith('two');
  fireEvent.click(screen.getByRole('radio', { name: 'Light' }));
  expect(state.update).toHaveBeenCalledWith({ mode: 'light' });
  press('Log out');
  expect(calls.onLogout).toHaveBeenCalledOnce();
  expect(document.querySelector('[class*="dot"]')).toBeNull();
});
