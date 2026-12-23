import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PasswordInput } from './PasswordInput';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('PasswordInput', () => {
  it('reveals and masks the same value by keyboard without submitting the form', async () => {
    const submit = vi.fn((event) => event.preventDefault());
    render(
      <form onSubmit={submit}>
        <PasswordInput name="secret" label="Password" />
      </form>,
    );
    const input = screen.getByLabelText('Password');
    const toggle = screen.getByRole('button', { name: 'APP_INSTALL_FORM_SHOW_PASSWORD' });
    expect(input).toHaveAttribute('type', 'password');
    await userEvent.type(input, 'sample');
    await userEvent.tab();
    expect(toggle).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(input).toHaveAttribute('type', 'text');
    expect(toggle).toHaveAccessibleName('APP_INSTALL_FORM_HIDE_PASSWORD');
    await userEvent.click(toggle);
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveValue('sample');
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps validation attached and disables the reveal button while saving', () => {
    render(<PasswordInput name="secret" label="Password" disabled error="Required" />);
    const input = screen.getByLabelText('Password');
    expect(input).toHaveAccessibleDescription('Required');
    expect(input).toBeInvalid();
    expect(screen.getByRole('button')).toBeDisabled();
  });
});
