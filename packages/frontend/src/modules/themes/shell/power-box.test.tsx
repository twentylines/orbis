import { checkTemplate } from '@runtipi/common/schemas/theme/template';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ViewAction } from '@runtipi/common/schemas/template-view';
import type { ShellActions } from '@/modules/widgets/template-actions';
import { createPowerBox } from './power-box';

const world = vi.hoisted(() => ({
  operator: true,
  control: undefined as 'orbis' | 'server' | undefined,
  sentinel: vi.fn(),
  request: vi.fn(async () => new Response(null, { status: 503 })),
}));
vi.mock('@/lib/dashboard-json', () => ({ sendJson: world.request }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { powerControl: world.control } }) }));
vi.mock('../templates/page-arrangement', () => ({ useFormat: () => String }));
vi.mock('../templates/theme-scope', async () => {
  const { themeTypes } = await vi.importActual<typeof import('../templates/template-names')>('../templates/template-names');
  const { powerWords } = await vi.importActual<typeof import('../templates/power-words')>('../templates/power-words');
  return {
    useThemeScope: (_: unknown, { values, lists }: { values: object; lists: object }) => ({
      types: themeTypes,
      values: { ...powerWords(world.operator ? (world.control ?? 'orbis') : null), ...values },
      lists,
    }),
  };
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
const all = `<part name="power.title">{power.title}</part><part name="power.text">{power.text}</part><repeat items="choices"><part name="power.choice">{title}</part></repeat>${cancel}`;
const list = `<slot name="choice"/><p>{choice.detail}</p><part name="button" action="confirm-choice">OK</part>${cancel}`;

beforeEach(() => {
  world.operator = true;
  world.control = undefined;
  vi.clearAllMocks();
});
afterEach(cleanup);

test.each([
  [undefined, 'orbis', 'Turn off Orbis', 'Your apps keep running.'],
  ['orbis', 'orbis', 'Turn off Orbis', 'Your apps keep running.'],
  ['server', 'server', 'Turn off this server', 'Turn off and Restart stop all apps.'],
] as const)('with %s chosen, Restart and Turn off act on %s and the box says so', async (control, target, title, text) => {
  world.control = control;
  show(all);
  screen.getByText(title);
  screen.getByText(text);
  for (const [name, action] of [
    ['Suspend Orbis', 'suspend-orbis'],
    ['Restart', `restart-${target}`],
    ['Turn off', `turn-off-${target}`],
  ] as const) {
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(world.sentinel).toHaveBeenLastCalledWith(action));
  }
  expect(world.request).toHaveBeenCalledTimes(target === 'orbis' ? 3 : 1);
  fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
  expect(logOut).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(4);
});

test('Turn off ends Orbis without a second question, in every tab', async () => {
  world.request.mockResolvedValueOnce(Response.json({ state: 'accepted' }, { status: 202 }));
  const said = vi.fn();
  const channel = new BroadcastChannel('orbis-power');
  channel.onmessage = ({ data }) => said(data);
  show(all);
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
  await waitFor(() => expect(said).toHaveBeenCalledWith('stop-orbis'));
  channel.close();
  expect(world.request).toHaveBeenCalledWith('/api/host-updates/orbis/power', { body: { action: 'shutdown' }, timeout: 15_000 });
  expect(world.sentinel).not.toHaveBeenCalled();
});

test('a button for one of the two ignores the setting', () => {
  world.control = 'orbis';
  show(`<part name="power.choice" action="log-out">a</part><part name="power.choice" action="suspend-orbis">b</part>
    <part name="power.choice" action="restart-server">Restart server</part><part name="power.choice" action="turn-off-server">Off</part>${cancel}`);
  fireEvent.click(screen.getByRole('button', { name: 'Restart server' }));
  expect(world.sentinel).toHaveBeenCalledWith('restart-server');
});

test('a choice in a list only counts once it is confirmed', async () => {
  world.control = 'server';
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
  world.control = 'server';
  show(all);
  screen.getByText('Your apps keep running.');
  expect(screen.queryByText(/Turn off/)).toBeNull();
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
