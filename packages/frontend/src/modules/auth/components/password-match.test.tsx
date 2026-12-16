import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ChangePasswordForm } from '@/modules/settings/components/change-password-form/change-password-form';
import { RegisterForm } from './register-form';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({ changePasswordMutation: () => ({}) }));

afterEach(cleanup);

it.each(['register', 'settings'])('marks both mismatched passwords and clears both when either changes in %s', async (mode) => {
  const client = new QueryClient();
  const submit = vi.fn();
  const view = render(
    <QueryClientProvider client={client}>
      {mode === 'register' ? <RegisterForm onSubmit={submit} loading={false} /> : <ChangePasswordForm />}
    </QueryClientProvider>,
  );
  const [existing, password, confirmation] = view.container.querySelectorAll('input');
  if (!existing || !password || !confirmation?.form) throw new Error('Expected three fields');
  const enter = (input: HTMLInputElement, value: string) => fireEvent.change(input, { target: { value } });
  enter(existing, 'sample123');
  enter(password, 'first-password');
  enter(confirmation, 'other-password');
  fireEvent.submit(confirmation.form);
  const error = await view.findByRole('alert');
  expect(existing.getAttribute('aria-invalid')).toBe('false');
  expect(submit).not.toHaveBeenCalled();
  for (const field of [password, confirmation]) {
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')).toBe(error.id);
  }
  enter(password, 'other-password');
  await waitFor(() => expect(view.queryByRole('alert')).toBeNull());
  enter(confirmation, 'oops');
  await view.findByRole('alert');
  enter(confirmation, 'other-password');
  await waitFor(() => expect(view.queryByRole('alert')).toBeNull());
  for (const field of [password, confirmation]) {
    expect(field.getAttribute('aria-invalid')).toBe('false');
    expect(field.hasAttribute('aria-describedby')).toBe(false);
  }
  client.clear();
});
