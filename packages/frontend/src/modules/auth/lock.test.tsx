import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LockScreen } from './components/lock-screen';
import { useLock } from './use-lock';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
let answer: unknown;
beforeEach(() => {
  answer = { lock: null };
  vi.stubGlobal('fetch', async () => (answer ? Response.json(answer) : new Response('', { status: 502 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows a locked device no fields, and lets the page free once it is unlocked', async () => {
  const view = render(<LockScreen lock={{ lock: 'device', address: '192.168.1.23' }} />);
  expect(view.getByRole('heading', { name: 'AUTH_ERROR_DEVICE_LOCKED' })).toBe(document.activeElement);
  expect(view.getByText('192.168.1.23')).toBeTruthy();
  expect(view.getByText('orbis unlock')).toBeTruthy();
  expect(document.querySelector('input, button')).toBeNull();
  expect(document.documentElement.dataset.orbisLocked).toBe('');
  view.rerender(<LockScreen lock={{ lock: null }} />);
  expect(document.documentElement.dataset.orbisLocked).toBeUndefined();
  await waitFor(() => expect(view.queryByRole('heading')).toBeNull(), { timeout: 2000 });
});

it('names only the command when nobody stayed signed in', () => {
  const view = render(<LockScreen lock={{ lock: 'lockdown', keepSignedIn: false }} />);
  expect(view.queryByText('AUTH_LOCK_END')).toBeNull();
  view.rerender(<LockScreen lock={{ lock: 'lockdown', keepSignedIn: true }} />);
  expect(view.getByText('AUTH_LOCK_END')).toBeTruthy();
});

it('notices by itself that it was unlocked, and stays locked while the server does not answer', async () => {
  const { result } = renderHook(() => useLock({ lock: 'device', address: null }));
  answer = undefined;
  await act(async () => void fireEvent.focus(window));
  expect(result.current.lock.lock).toBe('device');
  answer = { lock: null };
  await act(async () => void fireEvent.focus(window));
  await waitFor(() => expect(result.current.lock.lock).toBeNull());
});
