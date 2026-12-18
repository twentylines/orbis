import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { MotionPreferences } from '@/desktop/motion-preferences';
import { PackagePages } from './package-pages';

test('package details expand in place and Escape closes the log before the list', () => {
  render(
    <MotionPreferences reduced>
      <PackagePages
        available
        fullUpgrade={false}
        history={<pre>Installed curl</pre>}
        renderOverview={(toggle, expanded) => (
          <>
            <h2>{expanded ? 'Package details' : 'Operating system'}</h2>
            {toggle}
            <button type="button">Update system</button>
          </>
        )}
        renderPackages={(history, log) => (
          <>
            {history}
            {log}
            <span>curl</span>
          </>
        )}
      />
    </MotionPreferences>,
  );
  const download = screen.getByText('Update system');
  const trigger = screen.getByRole('button', { name: 'Package details and exclusions' });
  expect(screen.queryByText('Last update')).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByRole('heading').textContent).toBe('Package details');
  expect(screen.getByText('Update system')).toBe(download);
  const history = screen.getByRole('button', { name: 'Last update' });
  fireEvent.click(history);
  fireEvent.keyDown(screen.getByText('Installed curl'), { key: 'Escape' });
  expect(history.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(history);
  fireEvent.keyDown(history, { key: 'Escape' });
  expect(document.activeElement).toBe(trigger);
  expect(screen.queryByText('curl')).toBeNull();
  expect(screen.getByRole('heading').textContent).toBe('Operating system');
});
