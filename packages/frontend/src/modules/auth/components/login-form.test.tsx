import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import type { AuthProblem } from './auth-stages';
import { LoginForm } from './login-form';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(cleanup);

const form = (state: { loading: boolean; problem?: AuthProblem }) => (
  <MemoryRouter>
    <LoginForm {...state} onSubmit={() => {}} loginType="" onPasskey={() => {}} warmPasskey={() => {}} passkeyAvailable={false} onEdit={() => {}} />
  </MemoryRouter>
);

it('returns to the password after it was refused, and leaves a failed passkey alone', async () => {
  const view = render(form({ loading: false }));
  const password = view.container.querySelector<HTMLInputElement>('input[name="password"]');
  if (!password) throw new Error('Expected a password field');
  view.rerender(form({ loading: false, problem: { message: 'The passkey was not used.' } }));
  expect(document.activeElement).not.toBe(password);
  view.rerender(form({ loading: false }));
  fireEvent.change(password, { target: { value: 'wrong' } });
  view.rerender(form({ loading: true }));
  view.rerender(form({ loading: true, problem: { message: 'Wrong password' } }));
  expect(document.activeElement).not.toBe(password);
  view.rerender(form({ loading: false, problem: { message: 'Wrong password' } }));
  await waitFor(() => expect(document.activeElement).toBe(password));
  expect([password.selectionStart, password.selectionEnd]).toEqual([0, 5]);
});

it('cannot be sent during a pause, which counts down', () => {
  const view = render(form({ loading: false }));
  for (const [name, value] of [
    ['username', 'sam'],
    ['password', 'secret'],
  ])
    fireEvent.change(view.container.querySelector(`input[name="${name}"]`) as HTMLInputElement, { target: { value } });
  const button = view.container.querySelector<HTMLButtonElement>('button[type="submit"]');
  expect([button?.disabled, button?.textContent]).toEqual([false, 'AUTH_LOGIN_SUBMIT']);
  view.rerender(form({ loading: false, problem: { message: 'Too many wrong tries', wait: '0:20' } }));
  expect([button?.disabled, button?.textContent]).toEqual([true, 'AUTH_LOGIN_SUBMIT']);
  expect(view.getByRole('timer').textContent).toBe('0:20');
  expect(view.container.querySelector<HTMLInputElement>('input[name="password"]')?.disabled).toBe(false);
});
