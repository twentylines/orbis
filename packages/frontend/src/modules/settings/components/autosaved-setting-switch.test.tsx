import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SettingToggle } from '../hooks/use-autosaved-toggle';
import { AutosavedSettingSwitch } from './autosaved-setting-switch';

const activity = vi.hoisted(() => vi.fn());
vi.mock('../pages/settings-save', () => ({ useSettingsPreferenceActivity: activity }));
afterEach(cleanup);

const toggle: SettingToggle = {
  id: 'one',
  checked: false,
  pending: false,
  saved: false,
  disabled: false,
  error: 'This could not be read.',
  setChecked: () => undefined,
};

it('holds a window back only for a choice that was not saved, not for a setting that could not be read', () => {
  const { rerender } = render(<AutosavedSettingSwitch toggle={toggle} label="Visible" />);
  expect(activity).toHaveBeenLastCalledWith(false, false, false);
  rerender(<AutosavedSettingSwitch toggle={{ ...toggle, retry: () => undefined }} label="Visible" />);
  expect(activity).toHaveBeenLastCalledWith(false, false, true);
});
