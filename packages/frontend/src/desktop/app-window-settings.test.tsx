import { fireEvent, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { WindowSettings } from './app-window';

vi.mock('./app-window-settings', () => ({
  default: vi.fn(() => {
    if (missing) throw new Error('Missing settings file');
    return <div>Loaded settings</div>;
  }),
}));
let missing = true;

test('a failed settings load can be retried without replacing the workspace', async () => {
  const view = render(
    <>
      <input aria-label="Other window" />
      <WindowSettings request={{ urn: 'test:local', name: 'Test' }} onSaved={vi.fn()} />
    </>,
  );
  const other = view.getByLabelText('Other window');
  const retry = await view.findByRole('button', { name: 'Retry' });
  missing = false;
  fireEvent.click(retry);
  await view.findByText('Loaded settings');
  expect(view.getByLabelText('Other window')).toBe(other);
  view.unmount();
});
