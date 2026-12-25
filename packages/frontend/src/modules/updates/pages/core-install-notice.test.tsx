import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import toast from 'react-hot-toast';
import { afterEach, expect, test, vi } from 'vitest';
import { OrbisToaster } from '@/components/notifications/orbis-toaster';
import { applyCoreUpdate } from '@/desktop/core-update-api';
import { setOpenPages } from '@/desktop/open-pages';
import { CoreInstallProvider, useInstallReview } from './core-install-notice';

vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: true } }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopDisplay: () => ({ preferences: { preset: 'ocean' }, resolvedMode: 'dark' }) }));
vi.mock('@/desktop/core-update-api', () => ({ applyCoreUpdate: vi.fn() }));
vi.mock('@/desktop/host-update-watch', () => ({
  rememberAcceptedCoreUpdate: vi.fn(),
  useHostUpdateWatch: () => ({
    core: { currentTag: 'v0.9.14-beta.5', available: true, enrolled: true, imageMatches: true, coreState: 'running', coreHealth: 'healthy' },
  }),
}));

const planId = '3a8c6a76-2040-4962-be53-5e54730576e0';
const review = {
  installed: 'v0.9.14-beta.5',
  tag: 'v0.9.14-rc.1',
  currentRuntipiVersion: '4.12.0',
  targetRuntipiVersion: '4.12.0',
  crossesRuntipiBoundary: false,
  hostUpdateSupported: true,
  warning: null,
  plan: { planId },
};

function Page({ updates, expired }: { updates: boolean; expired: boolean }) {
  const install = useInstallReview();
  return (
    <>
      <button type="button" onClick={() => install?.setReview({ ...review, deadline: Date.now() + (expired ? -1 : 60000) })}>
        Download ready
      </button>
      {updates && <div ref={install?.setSlot} />}
    </>
  );
}

function desktop(expired = false) {
  const session = {};
  const client = new QueryClient();
  return (updates = false, suspended = false) => (
    <QueryClientProvider client={client}>
      <OrbisToaster>
        <CoreInstallProvider session={session} suspended={suspended}>
          <Page updates={updates} expired={expired} />
        </CoreInstallProvider>
      </OrbisToaster>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  toast.remove();
  vi.resetAllMocks();
});

test('keeps a verified update actionable in the tray without taking focus or replacing the page', async () => {
  const view = desktop();
  const { rerender } = render(view());
  const page = screen.getByText('Download ready');
  page.focus();
  fireEvent.click(page);
  const tray = within(screen.getByLabelText('Notifications'));
  expect(page).toHaveFocus();
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() => expect(tray.getByText('Update to Orbis 0.9.14 GC?')).toBeVisible());
  expect(tray.getAllByRole('button')).toHaveLength(2);
  act(() => {
    toast.remove();
  });
  expect(tray.getByText('Orbis will restart automatically.')).toBeVisible();
  rerender(view(true));
  await waitFor(() => expect(screen.getByRole('group', { name: 'Update?' })).toBeVisible());
  await waitFor(() => expect(tray.queryByText('Update to Orbis 0.9.14 GC?')).toBeNull());
  rerender(view());
  fireEvent.click(tray.getByLabelText('Cancel update'));
  await waitFor(() => expect(tray.queryByLabelText('Update')).toBeNull());
  expect(applyCoreUpdate).not.toHaveBeenCalled();
});

test('submits only the verified plan and retires both choices on approval', async () => {
  vi.mocked(applyCoreUpdate).mockResolvedValue({ jobId: planId, state: 'running' });
  render(desktop()());
  fireEvent.click(screen.getByText('Download ready'));
  const confirm = screen.getByLabelText('Update');
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await waitFor(() => expect(applyCoreUpdate).toHaveBeenCalledWith(planId, review.tag));
  expect(applyCoreUpdate).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByLabelText('Cancel update')).toBeNull());
});

test('asks about unsaved work in the page windows first, and starts nothing when somebody keeps editing', async () => {
  const mayLeave = vi.fn(async () => false);
  const close = setOpenPages({ mayLeave } as never);
  render(desktop()());
  fireEvent.click(screen.getByText('Download ready'));
  fireEvent.click(screen.getByLabelText('Update'));
  await waitFor(() => expect(mayLeave).toHaveBeenCalledOnce());
  expect(applyCoreUpdate).not.toHaveBeenCalled();
  mayLeave.mockResolvedValue(true);
  vi.mocked(applyCoreUpdate).mockResolvedValue({ jobId: planId, state: 'running' });
  fireEvent.click(screen.getByLabelText('Update'));
  await waitFor(() => expect(applyCoreUpdate).toHaveBeenCalledOnce());
  close();
});

test('an expired prompt cannot install and does not survive suspension', async () => {
  const view = desktop(true);
  const { rerender } = render(view());
  fireEvent.click(screen.getByText('Download ready'));
  expect(screen.getByRole('alert')).toHaveTextContent('Review expired');
  expect(screen.getByLabelText('Update')).toBeDisabled();
  rerender(view(false, true));
  rerender(view());
  await waitFor(() => expect(screen.queryByLabelText('Update')).toBeNull());
  expect(applyCoreUpdate).not.toHaveBeenCalled();
});
