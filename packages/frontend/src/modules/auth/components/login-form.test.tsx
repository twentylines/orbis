import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { LoginForm } from './login-form';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(cleanup);

const form = (state: { loading: boolean; error?: string }) => (
  <MemoryRouter>
    <LoginForm {...state} onSubmit={() => {}} loginType="" onPasskey={() => {}} warmPasskey={() => {}} passkeyAvailable={false} onEdit={() => {}} />
  </MemoryRouter>
);

it('returns to the password after it was refused, and leaves a failed passkey alone', async () => {
  const view = render(form({ loading: false }));
  const password = view.container.querySelector<HTMLInputElement>('input[name="password"]');
  if (!password) throw new Error('Expected a password field');
  view.rerender(form({ loading: false, error: 'The passkey was not used.' }));
  expect(document.activeElement).not.toBe(password);
  view.rerender(form({ loading: false }));
  fireEvent.change(password, { target: { value: 'wrong' } });
  view.rerender(form({ loading: true }));
  view.rerender(form({ loading: true, error: 'Wrong password' }));
  expect(document.activeElement).not.toBe(password);
  view.rerender(form({ loading: false, error: 'Wrong password' }));
  await waitFor(() => expect(document.activeElement).toBe(password));
  expect([password.selectionStart, password.selectionEnd]).toEqual([0, 5]);
});
