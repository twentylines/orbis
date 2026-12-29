import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { pairedIconUrl } from '@/desktop/cluster-data';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { showKeptPictures } from '@/lib/private-files';
import { AppLogo, AppPicture, pictureApp } from './app-logo';

vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const copyOf = (page: Element) => page.cloneNode(true) as Element;

it('reads the picture of a paired app once with the sign-in, and copies keep it after the page is gone', async () => {
  const url = pairedIconUrl({ id: 'other', name: 'Other', url: '', role: 'member', local: false, pairing: 'one' }, 'photos:store');
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = vi.fn(() => 'blob:photos');
      static override revokeObjectURL = revoke;
    },
  );
  const { promise, resolve: answer } = Promise.withResolvers<Response>();
  vi.mocked(dashboardFetch).mockReturnValue(promise);
  const page = render(
    <>
      <AppLogo url={url} />
      <AppPicture src={url} />
    </>,
  );
  const early = copyOf(page.container);
  showKeptPictures(early);
  expect(page.container.querySelectorAll(`img[src="${url}"]`)).toHaveLength(0);
  answer(new Response('image'));
  await waitFor(() => expect(page.container.querySelectorAll('img[src="blob:photos"]')).toHaveLength(2));
  const late = copyOf(page.container);
  page.unmount();
  expect(dashboardFetch).toHaveBeenCalledOnce();
  expect(dashboardFetch).toHaveBeenCalledWith(url, expect.anything());
  expect(revoke).not.toHaveBeenCalled();
  for (const copy of [early, late]) expect(copy.querySelectorAll('img[src="blob:photos"]')).toHaveLength(2);
  const drawn = document.createElement('img');
  pictureApp(drawn, url);
  expect(drawn.getAttribute('src')).toBe('blob:photos');
});
