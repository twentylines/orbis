import { readSentinelJson } from '@/modules/updates/sentinel-status';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { hostRequest } from '@/desktop/core-update-api';
import { SentinelConsole } from './sentinel-console';

vi.mock('@/desktop/core-update-api', () => ({ hostRequest: vi.fn() }));
vi.mock('@/modules/updates/sentinel-status', () => ({
  sentinelStatusOptions: () => ({ queryKey: ['sentinel'], queryFn: async () => ({ available: true }) }),
  sentinelStatusLabel: () => 'Running',
  readSentinelJson: vi.fn(async () => ({ version: 1, available: true, jobs: [] })),
}));

test('an interrupted job can be reviewed in Sentinel and submitted only after confirmation', async () => {
  const client = new QueryClient();
  const id = '332e7f58-d7a9-459a-aecb-4b5cce086d3a';
  const recover = vi.fn();
  vi.mocked(hostRequest).mockImplementation(async (path, body) => {
    if (path === 'recover') return recover(body);
    return { available: true, coreHealth: 'healthy', job: { state: 'interrupted', id, targetTag: 'v0.9.14-beta.3' } };
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  fireEvent.click(await view.findByText('Review recovery'));
  expect(recover).not.toHaveBeenCalled();
  fireEvent.click(view.getByText('Cancel'));
  expect(recover).not.toHaveBeenCalled();
  fireEvent.click(view.getByText('Review recovery'));
  fireEvent.click(view.getByText('Confirm recovery'));
  await waitFor(() => expect(recover).toHaveBeenCalledExactlyOnceWith({ jobId: id }));
  view.unmount();
  client.clear();
});

test('an earlier Sentinel installation needing review is distinct from the running Orbis version', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', currentTag: 'v0.9.14-beta.3', job: null });
  vi.mocked(readSentinelJson).mockResolvedValueOnce({
    version: 1,
    available: true,
    jobs: [
      { id: 'b'.repeat(32), phase: 'recovery-required', version: '0.1.0-dev.56', startedAt: 1700000000000, updatedAt: 1700000010000, download: null },
    ],
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  expect(await view.findByText('Sentinel update')).toBeTruthy();
  expect(view.getByText('Not completed')).toBeTruthy();
  expect(view.getByText('Check for updates').getAttribute('href')).toBe('/updates');
  expect(view.queryByText('No interrupted updates.')).toBeNull();
  expect(view.queryByText('Review recovery')).toBeNull();
  view.unmount();
  client.clear();
});
test('recovery checks the operator session before displaying private data or controls', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockRejectedValueOnce(Object.assign(new Error('private diagnostic'), { status: 403 }));
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  expect(await view.findByText('Only the server owner can manage recovery.')).toBeTruthy();
  expect(view.queryByText('private diagnostic')).toBeNull();
  expect(view.queryByText('Review recovery')).toBeNull();
  expect(view.queryByText('Offline update recovery')).toBeNull();
  view.unmount();
  client.clear();
});

test('the console separates power and dashboard actions, and cancel restores the selected control', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', currentTag: 'v0.9.14-beta.3', job: null });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  const suspend = await view.findByRole('button', { name: /Suspend Orbis/ });
  expect(suspend.textContent).toContain('Pause Orbis services and keep your apps running');
  suspend.focus();
  fireEvent.keyDown(suspend, { key: 'ArrowDown' });
  expect(document.activeElement?.textContent).toContain('Shut down Orbis');
  for (const name of ['Suspend Orbis', 'Shut down Orbis', 'Reset Orbis', 'Uninstall dashboard', 'Restart host', 'Shut down host']) {
    const opener = view.getByRole('button', { name: new RegExp(name) });
    fireEvent.click(opener);
    expect(view.getByLabelText('Operator password').getAttribute('type')).toBe('password');
    if (name === 'Shut down Orbis') {
      expect(opener.textContent).toContain('Stop Orbis and all the apps it manages');
      expect(view.getByText('orbis', { selector: 'code' }).parentElement?.textContent).toContain('run orbis in the server terminal');
      expect(view.getByText('Type SHUT DOWN ORBIS to confirm')).toBeTruthy();
    }
    if (name === 'Uninstall dashboard') expect(view.getByText('Type UNINSTALL ORBIS to confirm')).toBeTruthy();
    if (name === 'Reset Orbis') expect(view.getByRole('combobox')).toBeTruthy();
    fireEvent.click(view.getByText('Cancel'));
    expect(document.activeElement).toBe(opener);
    expect(view.queryByLabelText('Operator password')).toBeNull();
  }
  view.unmount();
  client.clear();
});
