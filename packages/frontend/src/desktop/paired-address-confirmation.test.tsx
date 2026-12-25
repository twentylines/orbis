import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useReviewedAppLaunch } from './paired-address-confirmation';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('only opens from approval and remembers the server and origin across mounts', () => {
  const launch = vi.fn(() => true);
  function Page({ id = 'one', port = 8443 }) {
    const { openApp, confirmation } = useReviewedAppLaunch(launch);
    const pairedServer = { id, name: 'Attic', role: 'member' as const, local: false, url: 'https://attic.local' };
    const request = { name: 'Photos', urn: `${id}/photos:store`, serverName: 'Attic', pairedServer, launchUrl: `https://photos.test:${port}/album` };
    return (
      <>
        <button type="button" onClick={() => openApp(request, true)}>
          Photos
        </button>
        {confirmation}
      </>
    );
  }
  const page = render(<Page />);
  fireEvent.click(page.getByText('Photos'));
  expect(page.getByText('Open https://photos.test:8443?')).toBeVisible();
  fireEvent.click(page.getByRole('button', { name: 'Cancel' }));
  expect(launch).not.toHaveBeenCalled();
  fireEvent.click(page.getByText('Photos'));
  fireEvent.click(page.getByRole('button', { name: 'Open' }));
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({ launchUrl: 'https://photos.test:8443/album' }), true);
  expect(localStorage.getItem('orbis-paired-address:one:https://photos.test:8443')).toBe('yes');
  page.unmount();
  const again = render(<Page />);
  fireEvent.click(again.getByText('Photos'));
  expect(launch).toHaveBeenCalledTimes(2);
  again.rerender(<Page id="two" />);
  fireEvent.click(again.getByText('Photos'));
  fireEvent.click(again.getByRole('button', { name: 'Cancel' }));
  again.rerender(<Page port={9443} />);
  fireEvent.click(again.getByText('Photos'));
  expect(again.getByText('Open https://photos.test:9443?')).toBeVisible();
  expect(launch).toHaveBeenCalledTimes(2);
});
