import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import toast, { useToasterStore } from 'react-hot-toast';
import { appContextOptions } from '@/api-client/@tanstack/react-query.gen';
import { assistantEvent } from '@/modules/assistant/assistant-access';
import { OrbisToaster } from './orbis-toaster';

vi.mock('@/desktop/preferences', () => ({ useDesktopDisplay: () => ({ preferences: { preset: 'test' }, resolvedMode: 'dark' }) }));
vi.mock('@/desktop/motion-preferences', () => ({ useReducedMotion: () => true }));
vi.mock('@/modules/interface-theme/theme-sound-events', () => ({ publishThemeSound: () => {} }));

const client = new QueryClient();
let state: ReturnType<typeof useToasterStore>;
function View() {
  state = useToasterStore();
  return null;
}
function element(selector: string, parent: ParentNode = document) {
  const target = parent.querySelector(selector);
  if (!target) throw new Error(selector);
  return target;
}
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const add = (id: string) =>
  act(() => {
    toast(id, { id, duration: 5000 });
  });
const first = () => state.toasts.find((item) => item.id === 'first');

beforeEach(() => {
  vi.useFakeTimers();
  render(
    <QueryClientProvider client={client}>
      <OrbisToaster>
        <View />
      </OrbisToaster>
    </QueryClientProvider>,
  );
  add('first');
  advance(1000);
});
afterEach(() => {
  cleanup();
  client.clear();
  toast.remove();
  vi.useRealTimers();
});

it('keeps the original remaining lifetime when a second notification arrives during hover', () => {
  const card = element('[data-notification-id="first"]');
  fireEvent.pointerOver(card);
  advance(6000);
  add('second');
  advance(1000);
  fireEvent.pointerOut(card, { relatedTarget: document.body });
  expect(first()?.pauseDuration).toBe(7000);
  advance(3999);
  expect(first()?.visible).toBe(true);
  advance(1);
  expect(first()?.visible).toBe(false);
});

it('pauses only once across repeated pointer movement, focus and overlap between cards', () => {
  const card = element('[data-notification-id="first"]');
  fireEvent.pointerOver(card);
  const started = state.pausedAt;
  advance(2000);
  fireEvent.pointerMove(card);
  const button = element('button', card);
  fireEvent.focus(button);
  add('second');
  const second = element('[data-notification-id="second"]');
  fireEvent.pointerOver(second);
  fireEvent.pointerOut(card, { relatedTarget: document.body });
  advance(3000);
  fireEvent.pointerOut(second, { relatedTarget: document.body });
  expect(state.pausedAt).toBe(started);
  advance(2000);
  fireEvent.blur(button, { relatedTarget: document.body });
  expect(state.pausedAt).toBeUndefined();
  expect(first()?.pauseDuration).toBe(7000);
});

it('resumes the remaining stack if a hovered notification disappears without a pointer event', () => {
  add('second');
  fireEvent.pointerOver(element('[data-notification-id="first"]'));
  advance(1000);
  act(() => {
    toast.dismiss('first');
  });
  expect(state.pausedAt).toBeUndefined();
  advance(5000);
  expect(state.toasts.some((item) => item.visible)).toBe(false);
});

it('keeps errors until somebody closes them, and lets everything else go by itself', () => {
  act(() => {
    toast.error('The disk is full.', { id: 'full' });
    toast.success('Saved.', { id: 'saved' });
  });
  advance(60_000);
  expect(state.toasts.filter((item) => item.visible).map(({ id }) => id)).toEqual(['full']);
});

it('shows the latest three, one of each, and the older ones once there is room', () => {
  act(() => {
    toast.remove();
    for (const text of ['one', 'two', 'three', 'four', 'four']) {
      vi.advanceTimersByTime(1);
      toast.error(text);
    }
  });
  const shown = () => [...document.querySelectorAll('.orbis-notification-message')].map(({ textContent }) => textContent);
  expect(shown()).toEqual(['four', 'three', 'two']);
  fireEvent.click(element('.orbis-notification-dismiss'));
  expect(shown()).toEqual(['three', 'two', 'one']);
});

it('lets the assistant look at every plain error, once it is set up', async () => {
  vi.useRealTimers();
  const text = 'Flightlog on Cassiopeia: The install of this app did not finish.';
  act(() => void toast.error(text, { id: 'refused' }));
  const card = element('[data-notification-id="refused"]');
  expect(card.textContent).toBe(text);
  act(() => void client.setQueryData(appContextOptions().queryKey, { user: { id: 1, operator: true }, assistantReady: true } as never));
  await vi.waitFor(() => expect(card.querySelector('.orbis-notification-action')?.textContent).toBe('Ask Orbis'));
  const asked = new Promise<CustomEvent>((resolve) =>
    window.addEventListener(assistantEvent, (event) => resolve(event as CustomEvent), { once: true }),
  );
  fireEvent.click(element('.orbis-notification-action', card));
  expect((await asked).detail).toMatchObject({ send: true, question: expect.stringContaining(text) });
  await vi.waitFor(() => expect(state.toasts.find(({ id }) => id === 'refused')?.visible).toBe(false));
});
