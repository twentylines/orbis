import type { AssistantAction, AssistantRequest } from '@runtipi/common/schemas/assistant';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'react-hot-toast';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Request } from './ask-agent';
import { AskCall } from './ask-call';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, { number = '' } = {}) => `${key}${number}` }) }));
vi.mock('@/desktop/motion-setting', () => ({ prefersReducedMotion: () => true }));
vi.mock('@/components/app-logo/app-logo', () => ({ AppLogo: () => null }));

let id = 0;
const action = (title: string): AssistantAction => ({
  type: 'action',
  id: `a${++id}`,
  title,
  details: [{ label: 'App', value: 'Jellyfin' }],
  destructive: false,
  state: 'waiting',
  at: 0,
});
const request: AssistantRequest = {
  type: 'request',
  id: 'r1',
  title: 'Which disk?',
  reason: 'Both have room.',
  options: [{ id: 'big', label: 'The big one' }],
  state: 'waiting',
  at: 0,
};
const field = { current: null as HTMLButtonElement | null };
let covered = false;
const onOpen = vi.fn();
const said = { onDecide: vi.fn(), onClaim: vi.fn(), onAnswer: vi.fn(async () => undefined) };
const call = (waiting: (AssistantAction | AssistantRequest)[], inBar = true) => (
  <>
    <AskCall
      field={inBar ? field : undefined}
      asking={waiting.length ? [{ conversation: 'c1', waiting, deciding: new Set(), ...said }] : []}
      onOpen={onOpen}
    />
    <Toaster />
  </>
);
/** Until a new card takes a press. */
const settled = () => act(() => new Promise((done) => setTimeout(done, 800)));
const popup = () => document.querySelector('.ask-call');

beforeEach(() => {
  document.body.innerHTML = '<div class="desktop-system-bar"><button>Search</button></div>';
  field.current = document.querySelector('button');
  covered = false;
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 40));
  document.elementFromPoint = () => (covered ? document.body : field.current);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

it('asks for one thing after the other out of the field, and goes once all is answered', async () => {
  const [first, second] = [action('Restart Jellyfin'), action('Update Immich')];
  const { rerender } = render(call([first, second]));
  expect(popup()).toHaveTextContent('ASK_CALL_COUNT2');
  expect(screen.queryByText('Update Immich')).toBeNull();
  await settled();
  await userEvent.click(screen.getByRole('button', { name: 'Allow: Restart Jellyfin' }));
  expect(said.onDecide).toHaveBeenCalledWith(first, true, false);
  rerender(call([second]));
  expect(screen.getByRole('button', { name: 'Decline: Update Immich' })).toBeVisible();
  expect(popup()).not.toHaveTextContent('ASK_CALL_COUNT');
  rerender(call([request]));
  await settled();
  await userEvent.click(screen.getByRole('button', { name: 'The big one' }));
  expect(said.onAnswer).toHaveBeenCalledWith(request, { options: ['big'] });
  rerender(call([]));
  expect(popup()).toBeNull();
});

it('stays aside once it was put aside, until something new is asked', async () => {
  const [first, second] = [action('Restart Jellyfin'), action('Update Immich')];
  const { rerender } = render(call([first]));
  await settled();
  await userEvent.click(screen.getByRole('button', { name: 'Allow: Restart Jellyfin' }));
  expect(popup()).not.toBeNull();
  await userEvent.click(document.body);
  expect(popup()).toBeNull();
  rerender(call([first, second]));
  expect(screen.getByRole('button', { name: 'Allow: Update Immich' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  expect(popup()).toBeNull();
});

it('is not put aside by a press beside it while something is written into it', async () => {
  const written = { ...request, id: 'r2', options: [], fields: [{ name: 'user', label: 'User name', isSecret: false }] };
  render(call([written]));
  await userEvent.type(screen.getByLabelText('User name'), 'anna');
  await userEvent.click(document.body);
  expect(screen.getByLabelText('User name')).toHaveValue('anna');
});

it('is a notification where there is no field, or while something lies over it, and never both', async () => {
  const first = action('Restart Jellyfin');
  const { rerender, unmount } = render(call([first], false));
  expect(await screen.findByRole('button', { name: 'Allow: Restart Jellyfin' })).toBeVisible();
  expect(popup()).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'ASK_CALL_OK. ASK_CALL_OPEN' }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith('c1');
  rerender(call([], false));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Allow: Restart Jellyfin' })).toBeNull(), { timeout: 3000 });
  unmount();
  vi.useFakeTimers();
  covered = true;
  render(call([first]));
  expect(document.querySelector('.ask-call, .ask-call-note')).toBeNull();
  act(() => void vi.advanceTimersByTime(750));
  expect(document.querySelectorAll('.ask-call, .ask-call-note')).toHaveLength(1);
  expect(popup()).toBeNull();
  act(() => screen.getByRole('button', { name: 'ASK_CALL_REPLY' }).click());
  expect(popup()).toHaveTextContent('Restart Jellyfin');
});

it('does not let one press answer two cards', async () => {
  const [first, second] = [action('Restart Jellyfin'), action('Update Immich')];
  const { rerender } = render(call([first, second]));
  await settled();
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Allow: Restart Jellyfin' }));
  rerender(call([second]));
  const next = screen.getByRole('button', { name: 'Allow: Update Immich' });
  await user.click(next);
  next.focus();
  await user.keyboard('{Enter}');
  expect(said.onDecide).toHaveBeenCalledExactlyOnceWith(first, true, false);
  await user.pointer({ keys: '[MouseLeft>]', target: next });
  await settled();
  await user.pointer('[/MouseLeft]');
  expect(said.onDecide).toHaveBeenCalledOnce();
  await settled();
  await user.click(next);
  expect(said.onDecide).toHaveBeenLastCalledWith(second, true, false);
});

it('takes the first press on a card, as soon as somebody can have seen it', async () => {
  const first = action('Restart Jellyfin');
  render(call([first]));
  await act(() => new Promise((done) => setTimeout(done, 320)));
  await userEvent.click(screen.getByRole('button', { name: 'Allow: Restart Jellyfin' }));
  expect(said.onDecide).toHaveBeenCalledExactlyOnceWith(first, true, false);
});

it('can be put aside while something is written, keeps that, and never keeps a private value', async () => {
  const fields = [
    { name: 'user', label: 'User name', isSecret: false },
    { name: 'password', label: 'Password', isSecret: true },
  ];
  const { unmount } = render(call([{ ...request, id: 'r3', options: [], fields }]));
  await userEvent.type(screen.getByLabelText('User name'), 'anna');
  await userEvent.type(screen.getByLabelText('Password'), 'maple77river');
  await settled();
  await userEvent.click(screen.getByRole('button', { name: 'ASK_CALL_LATER' }));
  expect(popup()).toBeNull();
  unmount();
  render(<Request request={{ ...request, id: 'r3', options: [], fields }} pending={false} onAnswer={said.onAnswer} />);
  expect(screen.getByLabelText('User name')).toHaveValue('anna');
  expect(screen.getByLabelText('Password')).toHaveValue('');
});

it('stands with its middle under the middle of the field, and goes along when the field grows', () => {
  let follow = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(run: () => void) {
        follow = run;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('innerWidth', 1440);
  const at = (left: number, wide: number) =>
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, 28, wide, 40));
  at(1054, 177);
  render(call([action('Restart Jellyfin')]));
  const place = () => {
    const { left, width } = (popup() as HTMLElement).style;
    return [Number.parseFloat(left), Number.parseFloat(width)];
  };
  expect(place()).toEqual([912.5, 460]);
  at(1000, 231);
  act(follow);
  expect(place()).toEqual([885.5, 460]);
  at(1300, 120);
  act(follow);
  expect(place()).toEqual([970, 460]);
});
