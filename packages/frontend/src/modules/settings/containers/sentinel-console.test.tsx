import { readSentinelJson } from '@/modules/updates/sentinel-status';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { openSuspensionScreen } from '@/lib/suspension';
import { beforeEach, expect, test, vi } from 'vitest';
import { hostRequest } from '@/desktop/core-update-api';
import { SentinelUnlock } from './sentinel-access';
import { SentinelShutdown } from './sentinel-shutdown';
import { SentinelConsole } from './sentinel-console';

vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: vi.fn() }));
vi.mock('@/lib/suspension', () => ({ openSuspensionScreen: vi.fn(), watchSuspension: vi.fn() }));
const token = 'a'.repeat(64);
beforeEach(() => {
  vi.clearAllMocks();
  let saved = false;
  vi.mocked(dashboardFetch).mockImplementation(async (url, init) => {
    if (String(url).endsWith('/docker-apps'))
      return Response.json({
        apps: [
          { id: 'a', powerKey: 'photos-key', name: 'test-photos', source: 'docker', running: 0, containers: [{ state: 'created' }] },
          { id: 'b', powerKey: 'dns-key', name: 'dns', source: 'docker', running: 1, containers: [{ state: 'running' }] },
          {
            id: 'c',
            name: 'orbis-retained-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-responder',
            source: 'docker',
            running: 0,
            containers: [{ state: 'exited' }],
          },
        ],
      });
    if (String(url).endsWith('/settings')) {
      const choice = JSON.parse(String(init?.body)).docker;
      if (choice) saved = choice.stop;
      return Response.json({
        apps: [{ urn: 'librespeed:local', running: true }],
        keepRunning: [],
        stopDocker: saved ? [{ powerKey: 'photos-key', name: 'test-photos' }] : [],
      });
    }
    if (String(url).endsWith('/lock')) return new Response(null, { status: 204 });
    return Response.json(init?.method === 'POST' ? { recoveryToken: token, lifetime: 600000 } : { requiresTotp: false });
  });
});
async function unlock(view: ReturnType<typeof render>) {
  const input = await view.findByLabelText('Orbis password');
  expect(view.queryByRole('navigation')).toBeNull();
  const button = view.getByRole('button', { name: 'Unlock' }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.change(input, { target: { value: 'fixture' } });
  fireEvent.click(button);
  await view.findByRole('navigation');
}
vi.mock('@/desktop/core-update-api', () => ({ hostRequest: vi.fn() }));
vi.mock('@/modules/updates/sentinel-status', () => ({
  sentinelStatusOptions: () => ({ queryKey: ['sentinel'], queryFn: async () => ({ available: true }) }),
  sentinelStatusLabel: () => 'Running',
  readSentinelJson: vi.fn(async () => ({ version: 1, available: true, jobs: [] })),
}));

test.each([
  ['password', 'AUTH_ERROR_INVALID_PASSWORD', 'Orbis password'],
  ['code', 'AUTH_ERROR_TOTP_INVALID_CODE', 'Verification code'],
])('a rejected %s highlights just that field until edited', async (field, message, label) => {
  const client = new QueryClient();
  const onUnlock = vi.fn();
  vi.mocked(dashboardFetch).mockImplementation(async (_url, init) =>
    init?.method === 'POST' ? Response.json({ message }, { status: 400 }) : Response.json({ requiresTotp: field === 'code' }),
  );
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelUnlock onUnlock={onUnlock} />
    </QueryClientProvider>,
  );
  const button = view.getByRole('button', { name: 'Unlock' }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.change(view.getByLabelText('Orbis password'), { target: { value: 'fixture' } });
  if (field === 'code') fireEvent.change(view.getByLabelText(label), { target: { value: '123456' } });
  fireEvent.click(button);
  const input = view.getByLabelText(label);
  await waitFor(() => expect(input.getAttribute('aria-invalid')).toBe('true'));
  expect(view.getByRole('alert').classList.contains('sr')).toBe(true);
  expect(view.container.querySelectorAll('[aria-invalid="true"]')).toHaveLength(1);
  expect(onUnlock).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '1' } });
  expect(input.getAttribute('aria-invalid')).toBe('false');
  expect(view.queryByRole('alert')).toBeNull();
  view.unmount();
  client.clear();
});

test('suspend goes directly from the confirmation to the power screen only after acceptance', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'starting', coreState: 'running', job: null });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  fireEvent.click(view.getByRole('button', { name: /Suspend Orbis/ }));
  const confirm = view.getByRole('button', { name: 'Suspend Orbis' });
  vi.mocked(dashboardFetch).mockResolvedValueOnce(new Response(null, { status: 409 }));
  fireEvent.click(confirm);
  await view.findByText(/The server is busy/);
  expect(openSuspensionScreen).not.toHaveBeenCalled();

  vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({ state: 'accepted', jobId: 'test' }));
  fireEvent.click(confirm);
  await waitFor(() => expect(openSuspensionScreen).toHaveBeenCalledTimes(1));
  expect(view.container.querySelector('.receipt')).toBeNull();
  expect(view.getByRole('dialog').contains(confirm)).toBe(true);
  view.unmount();
  client.clear();
});

test.each([null, { state: 'interrupted', id: '332e7f58-d7a9-459a-aecb-4b5cce086d3a', targetTag: 'v0.9.14-rc.2' }])(
  'shutdown sends one acknowledgement only after the warning is confirmed with job %j',
  async (job) => {
    const client = new QueryClient();
    vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: job ? 'unavailable' : 'healthy', job });
    const view = render(
      <QueryClientProvider client={client}>
        <SentinelConsole />
      </QueryClientProvider>,
    );
    await unlock(view);
    const controlCalls = () => vi.mocked(dashboardFetch).mock.calls.filter(([url]) => url === '/api/system-reset/control');
    fireEvent.click(view.getByRole('button', { name: /Shut down Orbis/ }));
    await view.findByText('orbis', { selector: 'code' });
    expect(controlCalls()).toHaveLength(0);
    expect(view.getByRole('dialog').querySelector('input')).toBeNull();
    vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({ state: 'accepted', jobId: 'test' }));
    fireEvent.click(view.getByRole('button', { name: 'Shut down Orbis' }));
    await view.findByText(/Shutting down Orbis/);
    await client.invalidateQueries({ queryKey: ['orbis-host-update-status'] });
    expect(view.queryByText(/Waiting for the Orbis controller/)).toBeNull();
    expect(view.queryByRole('dialog')).toBeNull();
    expect(controlCalls()).toHaveLength(1);
    expect(JSON.parse(String(controlCalls()[0]?.[1]?.body))).toEqual({ action: 'stop-orbis', recoveryToken: token, confirmation: 'SHUT DOWN ORBIS' });
    view.unmount();
    client.clear();
  },
);

test.each(['Restart host', 'Shut down host'])('%s waits five seconds and still needs an explicit confirmation', async (name) => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', job: null });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  const controlCalls = () => vi.mocked(dashboardFetch).mock.calls.filter(([url]) => url === '/api/system-reset/control');
  const open = view.getByRole('button', { name: new RegExp(name) });
  vi.useFakeTimers();
  try {
    fireEvent.click(open);
    const confirm = view.getByRole('button', { name: 'Wait 5s' }) as HTMLButtonElement;
    await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(confirm.disabled).toBe(true);
    expect(confirm.textContent).toBe('Wait 1s');
    if (!confirm.form) throw new Error('Expected a confirmation form');
    fireEvent.submit(confirm.form);
    expect(controlCalls()).toHaveLength(0);
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(open);
    const retry = view.getByRole('button', { name: 'Wait 5s' }) as HTMLButtonElement;
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(retry.disabled).toBe(false);
    expect(retry.textContent).toBe(name);
    expect(controlCalls()).toHaveLength(0);
    vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({ state: 'restarting', jobId: 'test' }));
    await act(async () => fireEvent.click(retry));
    expect(controlCalls()).toHaveLength(1);
    if (name === 'Shut down host') expect(view.getByText('Shutting down the server')).toBeTruthy();
    else expect(view.getByText(/Restart requested/)).toBeTruthy();
  } finally {
    view.unmount();
    client.clear();
    vi.useRealTimers();
  }
});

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
  await unlock(view);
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
  await unlock(view);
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
  await unlock(view);
  const suspend = await view.findByRole('button', { name: /Suspend Orbis/ });
  expect(suspend.textContent).toContain('Pause Orbis services and keep your apps running');
  suspend.focus();
  expect(fireEvent.keyDown(suspend, { key: 'ArrowRight' })).toBe(false);
  expect(document.activeElement?.textContent).toContain('Shut down Orbis');
  for (const name of ['Suspend Orbis', 'Shut down Orbis', 'Restart Orbis', 'Reset Orbis', 'Uninstall dashboard', 'Restart host', 'Shut down host']) {
    const opener = view.getByRole('button', { name: new RegExp(name) });
    fireEvent.click(opener);
    expect(view.queryByLabelText('Operator password')).toBeNull();
    if (name === 'Shut down Orbis') {
      expect(opener.textContent).toContain('Stop Orbis and managed apps');
      expect((await view.findByText('orbis', { selector: 'code' })).parentElement?.textContent).toContain('run orbis in the server terminal');
      expect(view.queryByRole('textbox')).toBeNull();
    }
    if (name === 'Uninstall dashboard') expect(view.getByText('Type UNINSTALL ORBIS to confirm')).toBeTruthy();
    if (name === 'Reset Orbis') {
      const trigger = view.getByRole('button', { name: 'Reset options' });
      expect(trigger.textContent).toBe('Choose a reset option');
      expect(document.activeElement).toBe(view.getByRole('heading', { name: 'Reset Orbis' }));
    }
    fireEvent.click(view.getByText('Cancel'));
    expect(document.activeElement).toBe(opener);
    expect(view.queryByLabelText('Operator password')).toBeNull();
  }
  view.unmount();
  client.clear();
});

test('Return to Orbis shows the workspace loader while revoking the grant and stays locked on Back', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', job: null });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const tools = document.createElement('div');
  tools.className = 'bar-tools';
  const exit = document.createElement('a');
  tools.append(exit);
  document.body.append(tools);
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  try {
    await unlock(view);
    fireEvent.click(exit);
    expect(view.queryByLabelText('Orbis password')).toBeNull();
    expect(view.getByText('Loading your workspace')).toBeTruthy();
    expect(document.querySelector('.desktop-wallpaper-layer')).toBeNull();
    expect(dashboardFetch).toHaveBeenCalledWith(
      '/api/system-reset/lock',
      expect.objectContaining({ body: JSON.stringify({ recoveryToken: token }), keepalive: true }),
    );
    fireEvent(window, new Event('pageshow'));
    expect(await view.findByLabelText('Orbis password')).toBeTruthy();
  } finally {
    view.unmount();
    tools.remove();
    vi.unstubAllGlobals();
    client.clear();
  }
});

test('Sentinel covers a pending reset and restores the form if the server rejects it', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', job: null });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  try {
    await unlock(view);
    fireEvent.click(view.getByRole('button', { name: /Reset Orbis/ }));
    fireEvent.keyDown(view.getByRole('button', { name: 'Reset options' }), { key: 'ArrowDown' });
    fireEvent.click(await view.findByRole('menuitemradio', { name: 'Keep all accounts' }));
    const input = view.getByLabelText('Type RESET ORBIS to confirm');
    fireEvent.change(input, { target: { value: 'RESET ORBIS' } });
    const request = Promise.withResolvers<Response>();
    vi.mocked(dashboardFetch).mockReturnValueOnce(request.promise);
    const form = input.closest('form');
    if (!form) throw new Error('Missing reset form');
    fireEvent.submit(form);
    expect(view.getByRole('dialog', { name: 'Requesting reset' })).toBeTruthy();
    request.resolve(Response.json({}, { status: 409 }));
    await waitFor(() => expect(view.queryByLabelText('Requesting reset')).toBeNull());
    expect(view.getByLabelText('Type RESET ORBIS to confirm')).toBeTruthy();
    expect(document.documentElement.dataset.orbisResetStartup).toBeUndefined();
  } finally {
    view.unmount();
    client.clear();
  }
});

test('leaving recovery discards the unlock and any pending confirmations', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', job: null });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  fireEvent.click(view.getByRole('button', { name: /Reset Orbis/ }));
  fireEvent.keyDown(view.getByRole('button', { name: 'Reset options' }), { key: 'ArrowDown' });
  fireEvent.click(await view.findByRole('menuitemradio', { name: 'Remove all accounts' }));
  expect(view.getByLabelText('Type REMOVE ACCOUNTS to confirm')).toBeTruthy();
  fireEvent(window, new Event('pagehide'));
  expect(await view.findByLabelText('Orbis password')).toBeTruthy();
  expect(view.queryByRole('navigation')).toBeNull();
  expect(dashboardFetch).toHaveBeenCalledWith(
    '/api/system-reset/lock',
    expect.objectContaining({ body: JSON.stringify({ recoveryToken: token }), keepalive: true }),
  );
  view.unmount();
  client.clear();
});

test('returning to a tab with a different session locks the console', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', job: null });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  vi.mocked(dashboardFetch).mockResolvedValueOnce(new Response(null, { status: 401 }));
  fireEvent(window, new Event('focus'));
  expect(await view.findByLabelText('Orbis password')).toBeTruthy();
  expect(view.queryByRole('navigation')).toBeNull();
  view.unmount();
  client.clear();
});

test('arrow navigation crosses managed switches, skips disabled Save and follows Docker columns without activating anything', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', job: null });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  const settings = view.getByRole('button', { name: /^Settings/ });
  fireEvent.click(settings);
  const managed = await view.findByRole('switch', { name: /LibreSpeed/ });
  const photos = await view.findByRole('switch', { name: 'Stop test-photos with Orbis' });
  const dns = view.getByRole('switch', { name: 'Stop dns with Orbis' });
  const start = view.getByRole('button', { name: 'Start test-photos' });
  const stop = view.getByRole('button', { name: 'Stop dns' });
  const calls = vi.mocked(dashboardFetch).mock.calls.length;
  const move = (key: string, target: HTMLElement) => {
    expect(fireEvent.keyDown(document.activeElement as HTMLElement, { key })).toBe(false);
    expect(document.activeElement).toBe(target);
  };
  managed.focus();
  move('ArrowDown', photos);
  move('ArrowDown', dns);
  move('ArrowRight', stop);
  move('ArrowUp', start);
  move('ArrowLeft', photos);
  move('ArrowUp', managed);
  move('ArrowUp', settings);
  expect(dashboardFetch).toHaveBeenCalledTimes(calls);
  expect(view.queryAllByRole('switch', { checked: true })).toHaveLength(0);
  view.unmount();
  client.clear();
});

test('Switch version uses the Orbis menu and waits for review before requesting a change', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockImplementation(async (path) =>
    path === 'versions'
      ? {
          installed: 'v0.9.14-beta.5',
          channel: 'nightly',
          versions: [
            { tag: 'v0.9.14-beta.4', operation: 'downgrade' },
            { tag: 'v0.9.14', operation: 'update' },
          ],
          minimum: '0.9.14',
          complete: true,
        }
      : { available: true, coreHealth: 'healthy', job: null },
  );
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  try {
    await unlock(view);
    fireEvent.click(view.getByRole('button', { name: 'Switch version' }));
    const trigger = await view.findByRole('button', { name: 'Choose a version' });
    expect(trigger.textContent).toBe('Select a release');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const downgrade = await view.findByRole('menuitemradio', { name: '0.9.14 beta 4 · Downgrade' });
    expect(view.getByRole('menuitemradio', { name: '0.9.14 · Update' })).toBeTruthy();
    fireEvent.click(downgrade);
    expect(trigger.textContent).toContain('Downgrade');
    expect(view.getByText(/A downgrade removes/)).toBeTruthy();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await view.findByRole('menuitemradio', { name: /Update/ }));
    expect(trigger.textContent).toContain('Update');
    expect(view.queryByText(/A downgrade removes/)).toBeNull();
    expect(vi.mocked(hostRequest).mock.calls.some(([path]) => path.startsWith('versions/'))).toBe(false);
  } finally {
    view.unmount();
    client.clear();
  }
});

test('the controls prioritise power choices and leave completed updates in the version view', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockImplementation(async (path) =>
    path === 'versions'
      ? { installed: 'v0.9.14-beta.5', channel: 'nightly', versions: [], minimum: '0.9.14', complete: true }
      : { available: true, coreHealth: 'healthy', currentTag: 'v0.9.14-beta.5', job: { state: 'complete', targetTag: 'v0.9.14-beta.5' } },
  );
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  expect(view.getByLabelText('Service status').textContent).toContain('0.9.14 beta 5');
  expect(view.queryByText('Recent installations')).toBeNull();
  expect(view.queryByText('Orbis update')).toBeNull();
  const controls = view.getByRole('button', { name: /Controls/ });
  view.getByRole('navigation').style.flexDirection = 'column';
  const versions = view.getByRole('button', { name: 'Switch version' });
  controls.focus();
  expect(fireEvent.keyDown(controls, { key: 'ArrowDown' })).toBe(false);
  expect(document.activeElement).toBe(versions);
  expect(versions.getAttribute('aria-current')).toBe('page');
  expect(view.getByRole('region', { name: 'Recent installations' }).textContent).toContain('Orbis 0.9.14 beta 5');
  expect(view.getByText('Recent installations').closest('details')).toBeNull();
  expect(view.queryByRole('button', { name: 'Recovery key' })).toBeNull();
  expect(view.queryByText('Back to controls')).toBeNull();
  fireEvent.keyDown(versions, { key: 'ArrowUp' });
  expect(controls.getAttribute('aria-current')).toBe('page');
  expect(document.activeElement).toBe(controls);
  fireEvent.keyDown(controls, { key: 'ArrowUp' });
  expect(await view.findByText('Other Docker apps')).toBeTruthy();
  expect(view.getByText('test-photos').parentElement?.textContent).toContain('Stopped');
  expect(view.getByText('dns').parentElement?.textContent).toContain('Running');
  const toggle = view.getByRole('switch', { name: 'Stop test-photos with Orbis' }) as HTMLInputElement;
  expect(toggle.checked).toBe(false);
  expect(view.getByRole('button', { name: 'Start test-photos' })).toBeTruthy();
  expect(view.getByRole('button', { name: 'Stop dns' })).toBeTruthy();
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.checked).toBe(true));
  expect((view.getByRole('switch', { name: 'Stop dns with Orbis' }) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.checked).toBe(false));
  expect(view.queryByText(/orbis-retained-/)).toBeNull();
  view.unmount();
  client.clear();
});

test.each([
  ['graphite', 0],
  ['frost', 1],
] as const)('shutdown on %s waits for repeated loss and keeps a fallback when the browser stays open', async (preset, closes) => {
  vi.useFakeTimers();
  const close = vi.spyOn(window, 'close').mockImplementation(() => undefined);
  const health = vi.fn().mockRejectedValue(new TypeError('offline')).mockRejectedValueOnce(new DOMException('slow', 'TimeoutError'));
  vi.stubGlobal('fetch', health);
  localStorage.setItem('server-desktop-preferences-v1', JSON.stringify({ preset }));
  const view = render(<SentinelShutdown host={false} closeTab />);
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600);
    });
    expect(close).not.toHaveBeenCalled();
    expect(view.getByText('Shutting down Orbis')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });
    expect(close).toHaveBeenCalledTimes(closes);
    expect(view.getByText('Orbis is offline')).toBeTruthy();
    expect(view.container.querySelector('p')?.textContent).toBe('Run orbis in the server’s terminal to use Orbis again.');
  } finally {
    view.unmount();
    localStorage.removeItem('server-desktop-preferences-v1');
    vi.useRealTimers();
    close.mockRestore();
    vi.unstubAllGlobals();
  }
});

test('a stuck update can be stopped only after review, without submitting a restore', async () => {
  const client = new QueryClient();
  const id = '332e7f58-d7a9-459a-aecb-4b5cce086d3a';
  vi.mocked(hostRequest).mockResolvedValue({
    available: true,
    coreHealth: 'unavailable',
    job: { state: 'running', id, targetTag: 'v0.9.14-rc.2', phase: 'restarting' },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  fireEvent.click(await view.findByText('Stop update'));
  fireEvent.click(view.getByText('Cancel'));
  const calls = () => vi.mocked(dashboardFetch).mock.calls.filter(([url]) => url === '/api/system-reset/control');
  expect(calls()).toHaveLength(0);
  fireEvent.click(view.getByText('Stop update'));
  vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({ state: 'accepted', jobId: id }));
  fireEvent.click(view.getByText('Confirm stop'));
  await view.findByText(/Stop requested/);
  expect(calls()).toHaveLength(1);
  expect(JSON.parse(String(calls()[0]?.[1]?.body))).toEqual({ action: 'interrupt', jobId: id, recoveryToken: token, confirmation: 'STOP UPDATE' });
  vi.mocked(hostRequest).mockResolvedValue({
    available: true,
    coreHealth: 'unavailable',
    job: { state: 'interrupted', id, targetTag: 'v0.9.14-rc.2' },
  });
  await act(async () => client.invalidateQueries({ queryKey: ['orbis-host-update-status'] }));
  expect(await view.findByText('Confirm recovery')).toBeTruthy();
  expect(vi.mocked(hostRequest).mock.calls.some(([route]) => route === 'recover')).toBe(false);
  view.unmount();
  client.clear();
});

test('reset offers takeover during an update and requires fresh credentials for app erasure', async () => {
  const client = new QueryClient();
  const id = '332e7f58-d7a9-459a-aecb-4b5cce086d3a';
  vi.mocked(hostRequest).mockResolvedValue({
    available: true,
    coreHealth: 'healthy',
    job: { state: 'running', id, targetTag: 'v0.9.14-rc.2', phase: 'restarting' },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  fireEvent.click(view.getByRole('button', { name: /Reset Orbis/ }));
  expect(view.getByRole('dialog').contains(view.getByText('Stop update'))).toBe(true);
  expect(view.queryByRole('button', { name: 'Reset options' })).toBeNull();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', job: null });
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['orbis-host-update-status'] });
  });
  fireEvent.keyDown(await view.findByRole('button', { name: 'Reset options' }), { key: 'ArrowDown' });
  fireEvent.click(await view.findByRole('menuitemradio', { name: 'Erase data' }));
  expect(view.getByRole('alert').textContent).toContain('Orbis-managed Docker apps');
  expect(view.getByLabelText('Current account password').hasAttribute('required')).toBe(true);
  expect(view.getByLabelText('Type ERASE DATA to confirm').hasAttribute('required')).toBe(true);
  expect(vi.mocked(dashboardFetch).mock.calls.some(([url]) => url === '/api/system-reset')).toBe(false);
  view.unmount();
  client.clear();
});

test('failed updates surface recovery actions directly instead of leaving Sentinel stuck on update status', async () => {
  const client = new QueryClient();
  const id = '332e7f58-d7a9-459a-aecb-4b5cce086d3a';
  vi.mocked(hostRequest).mockResolvedValue({
    available: true,
    coreHealth: 'unavailable',
    job: { state: 'failed', id, targetTag: 'v0.9.15-beta.1' },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  expect(await view.findByText('Failed')).toBeTruthy();
  expect(view.getByRole('button', { name: 'Review recovery' })).toBeTruthy();
  expect(view.queryByText('Review Orbis updates')).toBeNull();
  view.unmount();
  client.clear();
});
