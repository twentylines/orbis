import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ViewAction } from '@runtipi/common/schemas/template-view';
import type { ShellActions } from '@/modules/widgets/template-actions';
import { createPowerBox } from './power-box';

const world = vi.hoisted(() => ({ operator: true, sentinel: vi.fn() }));
vi.mock('../templates/page-arrangement', () => ({ useFormat: () => String }));
vi.mock('../templates/theme-scope', async () => {
  const { themeTypes } = await vi.importActual<typeof import('../templates/template-names')>('../templates/template-names');
  return { useThemeScope: (_: unknown, given: { values: object; lists: object }) => ({ types: themeTypes, ...given }) };
});
vi.mock('@/modules/widgets/template-actions', () => ({
  useTemplateActions: (shell: ShellActions) => ({
    able: (action: string) => action === 'log-out' || world.operator,
    press: ({ action }: ViewAction) => (action === 'log-out' ? shell['log-out'] : world.operator ? () => world.sentinel(action) : undefined),
    question: null,
  }),
}));

const close = vi.fn();
const logOut = vi.fn();
const show = (source: string) => {
  const { nodes, messages } = checkTemplate(source, 'power');
  expect(messages).toEqual([]);
  const Box = createPowerBox({ nodes, asset: () => undefined });
  render(<Box close={close} logOut={logOut} />);
};
const cancel = '<part name="button" action="cancel">Cancel</part>';
const all = `<part name="power.title">Turn off</part><repeat items="choices"><part name="power.choice">{title}</part></repeat>${cancel}`;
const list = `<slot name="choice"/><p>{choice.detail}</p><part name="button" action="confirm-choice">OK</part>${cancel}`;

beforeEach(() => {
  world.operator = true;
  vi.clearAllMocks();
});
afterEach(cleanup);

test('every choice does what it says and closes the box', () => {
  show(all);
  for (const [name, action] of [
    ['Suspend Orbis', 'suspend-orbis'],
    ['Restart', 'restart-server'],
    ['Turn off', 'turn-off-server'],
  ] as const) {
    fireEvent.click(screen.getByRole('button', { name }));
    expect(world.sentinel).toHaveBeenLastCalledWith(action);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
  expect(logOut).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(4);
});

test('a choice in a list only counts once it is confirmed', async () => {
  show(list);
  screen.getByText('Ends your session. Your apps keep running.');
  fireEvent.keyDown(screen.getByRole('button', { name: /What to do/ }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Restart' }));
  await screen.findByText('Restarts the server and interrupts every app.');
  expect(world.sentinel).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'OK' }));
  expect(world.sentinel).toHaveBeenCalledWith('restart-server');
  expect(logOut).not.toHaveBeenCalled();
});

test('an account that may not end the server is only offered to log out', () => {
  world.operator = false;
  show(all);
  expect(screen.getAllByRole('button').map(({ textContent }) => textContent)).toEqual(['Log out', 'Cancel']);
});

test('Cancel and Escape leave without doing anything', () => {
  show(all);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(2);
  expect(logOut).not.toHaveBeenCalled();
  expect(world.sentinel).not.toHaveBeenCalled();
});
