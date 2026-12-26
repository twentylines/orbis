import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { openSuspensionScreen } from '@/lib/suspension';
import { beforeEach, expect, test, vi } from 'vitest';
import { hostRequest } from '@/desktop/core-update-api';
import { SentinelUnlock } from './sentinel-access';
import { SentinelShutdown } from './sentinel-shutdown';
import { SentinelConsole } from './sentinel-console';

vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: vi.fn() }));
vi.mock('@/lib/suspension', () => ({ openSuspensionScreen: vi.fn() }));
const token = 'a'.repeat(64);
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(dashboardFetch).mockImplementation(async (url, init) => {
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

test('a passkey unlocks Sentinel and asks for a code only when the account wants one', async () => {
  const bytes = (text: string) => new TextEncoder().encode(text).buffer;
  const get = vi.fn(async () => ({
    id: 'one',
    response: { clientDataJSON: bytes('client'), authenticatorData: bytes('device'), signature: bytes('signature') },
  }));
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('PublicKeyCredential', class {});
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get } });
  const sent: { passkeyFor?: string; passkey?: object; totpCode?: string }[] = [];
  vi.mocked(dashboardFetch).mockImplementation(async (_url, init) => {
    if (init?.method !== 'POST') return Response.json({ requiresTotp: true });
    const body = JSON.parse(String(init.body));
    sent.push(body);
    if (body.passkeyFor) return Response.json({ challenge: 'AAAA' });
    return body.totpCode
      ? Response.json({ recoveryToken: token, lifetime: 600000 })
      : Response.json({ message: 'AUTH_ERROR_TOTP_INVALID_CODE' }, { status: 400 });
  });
  const client = new QueryClient();
  const onUnlock = vi.fn();
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelUnlock onUnlock={onUnlock} />
    </QueryClientProvider>,
  );
  try {
    fireEvent.click(await view.findByRole('button', { name: 'Use a passkey' }));
    await view.findByText('Enter the code from your authenticator app.');
    const passkey = { id: 'one', clientDataJSON: 'Y2xpZW50', authenticatorData: 'ZGV2aWNl', signature: 'c2lnbmF0dXJl' };
    expect(sent.at(-1)).toEqual({ passkey });
    fireEvent.change(view.getByLabelText('Verification code'), { target: { value: '123456' } });
    fireEvent.click(view.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(onUnlock).toHaveBeenCalledOnce());
    expect(sent.at(-1)).toEqual({ passkey, totpCode: '123456' });
    expect(get).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
    client.clear();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'credentials');
  }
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

test('a missing disk with the app data is named, and nothing is blocked by it', async () => {
  const client = new QueryClient();
  const problem = 'The disk at /mnt/disk is not there.';
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', coreState: 'running', job: null, problem });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  await view.findByText(problem);
  fireEvent.click(view.getByRole('button', { name: /Restart Orbis/ }));
  expect(view.getByRole('button', { name: 'Restart Orbis' })).toHaveProperty('disabled', false);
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
    const controlCalls = () => vi.mocked(dashboardFetch).mock.calls.filter(([url]) => url === '/recovery/api/control');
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

test.each([
  ['Restart host', 'Restart anyway', 'restart'],
  ['Shut down host', 'Shut down anyway', 'shutdown'],
])('%s works while the dashboard is broken and can override system updates', async (name, anyway, action) => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({
    available: true,
    coreHealth: 'unavailable',
    job: { id: '332e7f58-d7a9-459a-aecb-4b5cce086d3a', state: 'interrupted', targetTag: 'v0.9.15-beta.1' },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  const bodies = () =>
    vi
      .mocked(dashboardFetch)
      .mock.calls.filter(([url]) => url === '/recovery/api/control')
      .map(([, init]) => JSON.parse(String(init?.body)));
  vi.useFakeTimers();
  try {
    fireEvent.click(view.getByRole('button', { name: new RegExp(name) }));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    const dialog = within(view.getByRole('dialog'));
    vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({}, { status: 423 }));
    await act(async () => fireEvent.click(dialog.getByRole('button', { name })));
    expect(dialog.getByText(/installing system updates/)).toBeTruthy();
    vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({ state: 'restarting', jobId: 'test' }));
    await act(async () => fireEvent.click(dialog.getByRole('button', { name: anyway })));
    expect(bodies()).toEqual([
      { action, recoveryToken: token },
      { action, recoveryToken: token, force: true },
    ]);
  } finally {
    vi.useRealTimers();
    view.unmount();
    client.clear();
  }
});

test.each(['Restart host', 'Shut down host'])('%s waits five seconds and still needs an explicit confirmation', async (name) => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', job: null });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  const controlCalls = () => vi.mocked(dashboardFetch).mock.calls.filter(([url]) => url === '/recovery/api/control');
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
  const recoveries = () => vi.mocked(dashboardFetch).mock.calls.filter(([url]) => url === '/recovery/api/control');
  // The dashboard is down in the middle of an update, so only the recovery service can do this.
  vi.mocked(hostRequest).mockImplementation(async (path) => {
    if (path !== 'status') throw Error('the dashboard is down');
    return { available: true, coreHealth: 'healthy', job: { state: 'interrupted', id, targetTag: 'v0.9.14-beta.3' } };
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  fireEvent.click(await view.findByText('Review recovery'));
  fireEvent.click(view.getByText('Cancel'));
  expect(recoveries()).toHaveLength(0);
  fireEvent.click(view.getByText('Review recovery'));
  fireEvent.click(view.getByText('Confirm recovery'));
  await waitFor(() => expect(recoveries()).toHaveLength(1));
  expect(JSON.parse(String(recoveries()[0]?.[1]?.body))).toEqual({ action: 'recover', jobId: id, recoveryToken: token });
  view.unmount();
  client.clear();
});

test.each([
  ['another job', { jobId: '7a4d7f0e-4a37-4e35-8f7b-54d1c1d6f0a1', state: 'recovering' }, false],
  ['an unknown state', { jobId: '332e7f58-d7a9-459a-aecb-4b5cce086d3a', state: 'accepted' }, false],
  ['this job being taken back', { jobId: '332e7f58-d7a9-459a-aecb-4b5cce086d3a', state: 'recovering' }, true],
  ['a start with nothing to take back', { jobId: '332e7f58-d7a9-459a-aecb-4b5cce086d3a', state: 'starting' }, true],
])('a recovery answer naming %s is checked against the reviewed job', async (_, answer, accepted) => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({
    available: true,
    coreHealth: 'unavailable',
    job: { state: 'interrupted', id: '332e7f58-d7a9-459a-aecb-4b5cce086d3a', targetTag: 'v0.9.14-beta.3' },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  fireEvent.click(await view.findByText('Review recovery'));
  vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json(answer, { status: 202 }));
  const checks = vi.mocked(hostRequest).mock.calls.length;
  fireEvent.click(view.getByText('Confirm recovery'));
  await waitFor(() => expect(vi.mocked(hostRequest).mock.calls.length).toBeGreaterThan(checks));
  await view.findByText('Review recovery');
  if (accepted) expect(view.queryByText(/Checking whether recovery started/)).toBeNull();
  else expect(await view.findByText(/Checking whether recovery started/)).toBeTruthy();
  view.unmount();
  client.clear();
});

test.each([
  [
    'another interrupted update',
    { state: 'interrupted', id: '7a4d7f0e-4a37-4e35-8f7b-54d1c1d6f0a1', targetTag: 'v0.9.14-beta.4' },
    'Review recovery',
  ],
  ['nothing', null, undefined],
])('a refused recovery shows %s in place of the reviewed job and says why', async (_, job, offers) => {
  const client = new QueryClient();
  const id = '332e7f58-d7a9-459a-aecb-4b5cce086d3a';
  const status = (job: object) => ({ available: true, coreHealth: 'unavailable', job });
  vi.mocked(hostRequest).mockResolvedValue(status({ state: 'interrupted', id, targetTag: 'v0.9.14-beta.3' }));
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  fireEvent.click(await view.findByText('Review recovery'));
  vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({ message: 'Another change is there now.', job, power: 'on' }, { status: 409 }));
  vi.mocked(hostRequest).mockReturnValue(new Promise(() => undefined));
  fireEvent.click(view.getByText('Confirm recovery'));
  expect(await view.findByText('Another change is there now.')).toBeTruthy();
  expect(view.queryByText(/beta 3/)).toBeNull();
  expect(view.queryByText('Review recovery')?.textContent).toBe(offers);
  expect(view.queryByText('Not completed')).toBeNull();
  expect(view.queryByText('Confirm recovery')).toBeNull();
  view.unmount();
  client.clear();
});

type Answers = Record<string, object | undefined>;
const nothing = { stops: [], notes: [], password: false };
const down = { available: true, coreState: 'exited', coreHealth: 'unknown', job: null };
/** Answers for each action of Sentinel, and for the task that an action started. */
function sentinelAnswers(answers: Answers, task: object = { state: 'done', step: 'removing', reason: null }) {
  vi.mocked(dashboardFetch).mockImplementation(async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (String(url).endsWith('/lock')) return new Response(null, { status: 204 });
    if (String(url).endsWith('/status')) return Response.json(body.taskId ? task : down);
    if (String(url).endsWith('/control')) {
      const answer = answers[body.action];
      return answer instanceof Response ? answer : Response.json(answer ?? { state: 'accepted', jobId: 'task' });
    }
    if (String(url).startsWith('/api/')) return Response.json({ message: 'The dashboard is busy.' }, { status: 503 });
    return Response.json(init?.method === 'POST' ? { recoveryToken: token, lifetime: 600000 } : { requiresTotp: false });
  });
}
const sent = (action: string) =>
  vi
    .mocked(dashboardFetch)
    .mock.calls.filter(([url]) => url === '/recovery/api/control')
    .map(([, init]) => JSON.parse(String(init?.body)))
    .filter((body) => body.action === action);
async function withoutDashboard(status?: number) {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockRejectedValue(Object.assign(new Error('private diagnostic'), { status }));
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  expect(view.queryByText(/private diagnostic/)).toBeNull();
  return { view, close: () => [view.unmount(), client.clear()] };
}
async function pick(view: ReturnType<typeof render>, menu: string, option: string) {
  fireEvent.keyDown(await view.findByRole('button', { name: menu }), { key: 'ArrowDown' });
  fireEvent.click(await view.findByRole('menuitemradio', { name: option }));
}
const checked = (view: ReturnType<typeof render>) =>
  waitFor(() => expect(view.getByRole('dialog').querySelector<HTMLButtonElement>('[type="submit"]')?.disabled).toBe(false));
function confirmWith(view: ReturnType<typeof render>, phrase: string) {
  const input = view.getByLabelText(`Type ${phrase} to confirm`) as HTMLInputElement;
  fireEvent.change(input, { target: { value: phrase } });
  if (!input.form) throw new Error('Missing form');
  fireEvent.submit(input.form);
}

test.each([undefined, 401])('every recovery control works without the dashboard after status %s', async (status) => {
  sentinelAnswers({ 'review-reset': { databaseLost: false, reason: null, keep: null, stops: [], notes: [], password: false } });
  const { view, close } = await withoutDashboard(status);
  for (const name of ['Reset Orbis', 'Uninstall dashboard']) {
    fireEvent.click(view.getByRole('button', { name: new RegExp(name) }));
    expect(view.queryByText(/Restart Orbis first|Sign in to Orbis first/)).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  }
  fireEvent.click(view.getByRole('button', { name: /Restart Orbis/ }));
  fireEvent.click(view.getByRole('button', { name: 'Restart Orbis' }));
  await waitFor(() => expect(sent('restart-orbis')).toEqual([{ action: 'restart-orbis', recoveryToken: token }]));
  close();
});

test.each([
  ['done', { state: 'done', step: 'removing', reason: null }, /The dashboard was removed/],
  [
    'failed',
    { state: 'failed', step: 'removing', reason: 'Docker does not answer. Restart the server.' },
    'Docker does not answer. Restart the server.',
  ],
])('an uninstall without the dashboard tells when it %s', async (_, task, result) => {
  sentinelAnswers({ 'review-uninstall': nothing }, task);
  const { view, close } = await withoutDashboard();
  fireEvent.click(view.getByRole('button', { name: /Uninstall dashboard/ }));
  await checked(view);
  confirmWith(view, 'UNINSTALL ORBIS');
  expect(await view.findByText(result)).toBeTruthy();
  expect(sent('uninstall')).toEqual([{ action: 'uninstall', recoveryToken: token, confirmation: 'UNINSTALL ORBIS', stops: [] }]);
  close();
});

test('an uninstall during a restore says what it ends and asks for the password from before', async () => {
  const note = 'A backup is being restored right now.';
  sentinelAnswers({ 'review-uninstall': { stops: ['restore'], notes: [note], password: true } });
  const { view, close } = await withoutDashboard();
  fireEvent.click(view.getByRole('button', { name: /Uninstall dashboard/ }));
  expect(await view.findByText(note)).toBeTruthy();
  fireEvent.change(view.getByLabelText('Account password from before the restore'), { target: { value: 'earlier' } });
  sentinelAnswers({ 'review-uninstall': { stops: ['restore'], notes: [note], password: true }, uninstall: new Response(null, { status: 400 }) });
  confirmWith(view, 'UNINSTALL ORBIS');
  expect(await view.findByText(/Uninstall was not confirmed. Check your password/)).toBeTruthy();
  expect(sent('uninstall')).toEqual([
    { action: 'uninstall', recoveryToken: token, confirmation: 'UNINSTALL ORBIS', stops: ['restore'], password: 'earlier' },
  ]);
  close();
});

test('a result that Sentinel lost is no success', async () => {
  const lost = 'Nobody knows any more how this went. Check the system status.';
  sentinelAnswers({ 'review-uninstall': nothing });
  const answer = vi.mocked(dashboardFetch).getMockImplementation();
  vi.mocked(dashboardFetch).mockImplementation(async (url, init) =>
    String(url).endsWith('/status') && String(init?.body).includes('taskId')
      ? Response.json({ message: lost }, { status: 404 })
      : (answer as typeof dashboardFetch)(url, init),
  );
  const { view, close } = await withoutDashboard();
  fireEvent.click(view.getByRole('button', { name: /Uninstall dashboard/ }));
  await checked(view);
  confirmWith(view, 'UNINSTALL ORBIS');
  expect(await view.findByText(lost)).toBeTruthy();
  expect(view.queryByText(/The dashboard was removed/)).toBeNull();
  close();
});

test('unlock and power do not wait for a status that never comes', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockReturnValue(new Promise(() => undefined));
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  vi.useFakeTimers();
  try {
    fireEvent.click(view.getByRole('button', { name: /Restart host/ }));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({ state: 'restarting', jobId: 'test' }));
    await act(async () => fireEvent.click(view.getByRole('button', { name: 'Restart host' })));
    expect(view.getByText(/Restart requested/)).toBeTruthy();
  } finally {
    vi.useRealTimers();
    view.unmount();
    client.clear();
  }
});

test.each([
  ['#restart', 'Restart host', 1],
  ['#shutdown', 'Shut down host', 1],
  ['#restart-orbis', 'Restart Orbis', 0],
  ['#stop-orbis', 'Shut down Orbis', 0],
])('a link with %s only opens its question, which waits as always and is not asked again', async (hash, name, waiting) => {
  window.location.hash = hash;
  const { view, close } = await unlockedWith({ job: null });
  try {
    await waitFor(() => expect(window.location.hash).toBe(''));
    const dialog = within(view.getByRole('dialog', { name }));
    expect(dialog.getAllByRole('button').filter((button) => (button as HTMLButtonElement).disabled)).toHaveLength(waiting);
    expect(sent(hash.slice(1))).toEqual([]);
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(view.queryByRole('dialog')).toBeNull();
  } finally {
    close();
  }
});

test('only a Sentinel that does not answer either is waited for', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockRejectedValue(new Error('down'));
  vi.mocked(dashboardFetch).mockImplementation(async () => new Response(null, { status: 502 }));
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  expect(await view.findByText(/Waiting for the Orbis controller/)).toBeTruthy();
  view.unmount();
  client.clear();
});

test('a lost database says what is lost before a reset can be confirmed', async () => {
  sentinelAnswers(
    {
      'review-reset': {
        databaseLost: true,
        reason: 'The database folder is missing.',
        keep: 'Accounts cannot be kept.',
        stops: ['orbis-backup-1.service'],
        notes: ['A backup is being made.'],
        password: false,
      },
    },
    { state: 'failed', step: 'accounts', reason: 'The disk is full. Nothing was changed.' },
  );
  const { view, close } = await withoutDashboard();
  fireEvent.click(view.getByRole('button', { name: /Reset Orbis/ }));
  expect((await view.findAllByRole('alert'))[0]?.textContent).toContain('You will lose all accounts, links, added app stores');
  expect(view.getByText('The database folder is missing.')).toBeTruthy();
  expect(view.getByText('A backup is being made.')).toBeTruthy();
  fireEvent.keyDown(view.getByRole('button', { name: 'Reset options' }), { key: 'ArrowDown' });
  expect((await view.findAllByRole('menuitemradio')).map((entry) => entry.textContent)).toEqual(['Remove all accounts']);
  fireEvent.click(view.getByRole('menuitemradio', { name: 'Remove all accounts' }));
  fireEvent.change(view.getByLabelText('Current account password'), { target: { value: 'fixture' } });
  confirmWith(view, 'REMOVE ACCOUNTS');
  expect(await view.findByText('The disk is full. Nothing was changed.')).toBeTruthy();
  expect(sent('reset')).toEqual([
    {
      action: 'reset',
      recoveryToken: token,
      confirmation: 'REMOVE ACCOUNTS',
      accounts: 'remove',
      databaseLost: true,
      stops: ['orbis-backup-1.service'],
      password: 'fixture',
    },
  ]);
  expect(vi.mocked(dashboardFetch).mock.calls.some(([url]) => url === '/api/system-reset')).toBe(false);
  close();
});

test('versions stay available without internet and an installation goes through Sentinel', async () => {
  const id = '332e7f58-d7a9-459a-aecb-4b5cce086d3a';
  sentinelAnswers({
    versions: {
      installed: 'v0.9.16-beta.5',
      channel: 'nightly',
      complete: false,
      offline: 'This server cannot reach GitHub.',
      versions: [{ tag: 'v0.9.16-beta.4', operation: 'downgrade' }],
    },
    'review-version': {
      currentTag: 'v0.9.16-beta.5',
      targetTag: 'v0.9.16-beta.4',
      operation: 'downgrade',
      identity: 'sha256:fixture',
      warnings: ['This version cannot read the current database.'],
    },
    'install-version': { state: 'accepted', jobId: id },
  });
  window.location.hash = '#versions';
  const { view, close } = await withoutDashboard();
  window.location.hash = '';
  expect(await view.findByText(/This server cannot reach GitHub.*already on this server/)).toBeTruthy();
  await pick(view, 'Choose a version', '0.9.16 beta 4 · Downgrade');
  fireEvent.click(view.getByRole('button', { name: 'Review version' }));
  expect(await view.findByText('This version cannot read the current database.')).toBeTruthy();
  expect(sent('install-version')).toEqual([]);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    fireEvent.click(view.getByRole('button', { name: 'Downgrade' }));
    expect(await view.findByText(/The installation has started/)).toBeTruthy();
    expect(sent('install-version')).toEqual([{ action: 'install-version', tag: 'v0.9.16-beta.4', identity: 'sha256:fixture', recoveryToken: token }]);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(view.getByText(/The installation has started/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(40_000));
    expect(view.getByText(/The installation did not start/)).toBeTruthy();
    expect(view.getByRole('button', { name: 'Review version' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
    close();
  }
});

test.each([
  ['the dashboard is down', { coreHealth: 'unavailable', job: null }],
  [
    'an update is stuck',
    { coreHealth: 'unavailable', job: { id: '332e7f58-d7a9-459a-aecb-4b5cce086d3a', state: 'interrupted', targetTag: 'v0.9.15' } },
  ],
])('the look is reset while %s, and the controls come back', async (_, status) => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, ...status });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  fireEvent.click(view.getByRole('button', { name: /Reset look/ }));
  const dialog = within(view.getByRole('dialog'));
  expect(dialog.getByText(/other accounts keep theirs/)).toBeTruthy();
  const confirm = dialog.getByRole('button', { name: 'Reset look' });
  vi.mocked(dashboardFetch).mockResolvedValueOnce(
    Response.json({ message: 'The look was not reset completely. The disk is full.' }, { status: 500 }),
  );
  fireEvent.click(confirm);
  await dialog.findByText('The look was not reset completely. The disk is full.');
  vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({ state: 'accepted', jobId: 'test' }, { status: 202 }));
  fireEvent.click(confirm);
  const back = await view.findByRole('button', { name: 'Back to controls' });
  expect(document.activeElement).toBe(back);
  const [, body] =
    vi
      .mocked(dashboardFetch)
      .mock.calls.filter(([url]) => url === '/recovery/api/control')
      .at(-1) ?? [];
  expect(JSON.parse(String(body?.body))).toEqual({ action: 'reset-look', recoveryToken: token });
  fireEvent.click(back);
  fireEvent.click(await view.findByRole('button', { name: /Reset look/ }));
  expect((within(view.getByRole('dialog')).getByRole('button', { name: 'Reset look' }) as HTMLButtonElement).disabled).toBe(false);
  view.unmount();
  client.clear();
});

test('the console separates power and dashboard actions, and cancel restores the selected control', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', currentTag: 'v0.9.14-beta.3', job: null });
  sentinelAnswers({ 'review-uninstall': nothing });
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
      expect(opener.textContent).toContain('keep your apps running');
      expect((await view.findByText('orbis', { selector: 'code' })).parentElement?.textContent).toContain('run orbis in the server terminal');
      expect(view.queryByRole('textbox')).toBeNull();
    }
    if (name === 'Uninstall dashboard') expect(await view.findByText('Type UNINSTALL ORBIS to confirm')).toBeTruthy();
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
      '/recovery/api/lock',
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

test('Sentinel covers a pending reset and takes over if the dashboard cannot do it', async () => {
  const { view, close } = await unlockedWith({ job: null });
  sentinelAnswers(
    { 'review-reset': { databaseLost: false, reason: null, keep: null, stops: [], notes: [], password: false } },
    { state: 'failed', step: 'accounts', reason: 'Not done.' },
  );
  fireEvent.click(view.getByRole('button', { name: /Reset Orbis/ }));
  await pick(view, 'Reset options', 'Keep all accounts');
  const request = Promise.withResolvers<Response>();
  vi.mocked(dashboardFetch).mockReturnValueOnce(request.promise);
  confirmWith(view, 'RESET ORBIS');
  expect(view.getByRole('dialog', { name: 'Requesting reset' })).toBeTruthy();
  request.resolve(Response.json({}, { status: 409 }));
  await waitFor(() => expect(view.queryByLabelText('Requesting reset')).toBeNull());
  expect(view.getByText(/Sentinel can do it instead/)).toBeTruthy();
  expect(document.documentElement.dataset.orbisResetStartup).toBeUndefined();
  await pick(view, 'Reset options', 'Keep all accounts');
  confirmWith(view, 'RESET ORBIS');
  expect(await view.findByText('Not done.')).toBeTruthy();
  expect(sent('reset')).toEqual([
    { action: 'reset', recoveryToken: token, confirmation: 'RESET ORBIS', accounts: 'keep', databaseLost: false, stops: [] },
  ]);
  close();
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
    '/recovery/api/lock',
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

test('Switch version uses the Orbis menu and waits for review before requesting a change', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreHealth: 'healthy', job: null });
  sentinelAnswers({
    versions: {
      installed: 'v0.9.16-beta.5',
      channel: 'nightly',
      versions: [
        { tag: 'v0.9.16-beta.4', operation: 'downgrade' },
        { tag: 'v0.9.16', operation: 'update' },
      ],
      complete: true,
      offline: null,
    },
  });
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
    const downgrade = await view.findByRole('menuitemradio', { name: '0.9.16 beta 4 · Downgrade' });
    expect(view.getByRole('menuitemradio', { name: '0.9.16 · Update' })).toBeTruthy();
    fireEvent.click(downgrade);
    expect(trigger.textContent).toContain('Downgrade');
    expect(view.getByText(/A downgrade removes/)).toBeTruthy();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await view.findByRole('menuitemradio', { name: /Update/ }));
    expect(trigger.textContent).toContain('Update');
    expect(view.queryByText(/A downgrade removes/)).toBeNull();
    expect(sent('review-version')).toEqual([]);
  } finally {
    view.unmount();
    client.clear();
  }
});

test('the controls prioritise power choices and leave completed updates in the version view', async () => {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({
    available: true,
    coreHealth: 'healthy',
    currentTag: 'v0.9.14-beta.5',
    job: { state: 'complete', targetTag: 'v0.9.14-beta.5' },
  });
  sentinelAnswers({ versions: { installed: 'v0.9.14-beta.5', channel: 'nightly', versions: [], complete: true, offline: null } });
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
  const calls = () => vi.mocked(dashboardFetch).mock.calls.filter(([url]) => url === '/recovery/api/control');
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
  expect(calls()).toHaveLength(1);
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

const job = (state: string, extra = {}) => ({ id: '332e7f58-d7a9-459a-aecb-4b5cce086d3a', targetTag: 'v0.9.15-beta.2', state, ...extra });
async function unlockedWith(status: object) {
  const client = new QueryClient();
  vi.mocked(hostRequest).mockResolvedValue({ available: true, coreState: 'running', coreHealth: 'healthy', ...status });
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelConsole />
    </QueryClientProvider>,
  );
  await unlock(view);
  return { view, close: () => [view.unmount(), client.clear()] };
}

test.each([
  ['rolled-back', 'healthy', 'Undone', /was undone and your previous version is running/],
  ['rolled-back', 'unhealthy', 'Undone', /was undone and your previous version was put back/],
  ['failed', 'healthy', 'Failed', /failed and your previous version is running/],
  ['failed', 'unhealthy', 'Failed', /beta 2 failed/i],
  ['interrupted', 'unhealthy', 'Interrupted', /stopped before it finished/],
])('an update that ended as %s with a %s dashboard says why', async (state, coreHealth, phase, outcome) => {
  const { view, close } = await unlockedWith({ coreHealth, job: job(state, { message: 'The new dashboard did not start.' }) });
  const update = within(view.getByRole('region', { name: 'Orbis update' }));
  expect(update.getByText(phase)).toBeTruthy();
  expect(update.getByText('The new dashboard did not start.')).toBeTruthy();
  expect(update.getByText(outcome)).toBeTruthy();
  close();
});

test('refusals keep the reason Sentinel gave', async () => {
  const { view, close } = await unlockedWith({ job: job('running', { phase: 'installing' }) });
  const refuse = (message: string) => vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({ message }, { status: 409 }));
  fireEvent.click(view.getByRole('button', { name: 'Stop update' }));
  refuse('This update has already finished.');
  fireEvent.click(view.getByRole('button', { name: 'Confirm stop' }));
  await view.findByText('This update has already finished.');
  close();
  const idle = await unlockedWith({ job: null });
  fireEvent.click(idle.view.getByRole('button', { name: /Suspend Orbis/ }));
  refuse('Wait for the backup to finish.');
  fireEvent.click(idle.view.getByRole('button', { name: 'Suspend Orbis' }));
  await idle.view.findByText('Wait for the backup to finish.');
  idle.close();
});

test('the console stays on its own page while Orbis sleeps', async () => {
  const { view, close } = await unlockedWith({ coreState: 'exited', coreHealth: 'unhealthy', suspended: true, job: null });
  expect(view.getByText('Suspended')).toBeTruthy();
  expect(view.getByRole('button', { name: /Restart Orbis/ })).toBeTruthy();
  close();
});
