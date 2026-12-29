import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DockerApp } from '@runtipi/common/schemas';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import toast from 'react-hot-toast';
import { DockerPower, dockerAppsKey } from './docker-power';
import { DockerManagement } from './docker-management';
import { DockerAppsSection } from './docker-apps';

const openApp = vi.hoisted(() => vi.fn());
const access = vi.hoisted(() => ({ value: {} }));
vi.mock('@/desktop/platform-access-context', () => ({ usePlatformAccess: () => access.value }));
vi.mock('@/desktop/app-launcher', () => ({ useAppLauncher: () => openApp }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: true } }) }));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn() } }));
vi.mock('@/desktop/window-visibility', () => ({ useWindowVisible: () => true }));
vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: vi.fn() }));
vi.mock('@/desktop/containers', () => ({
  useContainerTelemetry: () => ({ data: { containers: [{ id: 'web', cpuPercent: 2.5, memoryBytes: 1048576 }] } }),
}));
const app: DockerApp = {
  id: 'photos',
  name: 'Photos',
  powerKey: 'test',
  source: 'docker',
  removable: true,
  unavailableReason: null,
  running: 1,
  containers: [{ id: 'web', name: 'web', state: 'running', image: 'photos:v2', service: null }],
};
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  access.value = {};
});
it.each(['Start', 'Stop', 'Restart'])('shows %s progress on only the clicked action while Docker is pending', async (label) => {
  const client = new QueryClient();
  const target = label === 'Start' ? { ...app, running: 0, containers: app.containers.map((item) => ({ ...item, state: 'exited' })) } : app;
  client.setQueryData(dockerAppsKey, { apps: [target] });
  let done!: (value: Response) => void;
  vi.mocked(dashboardFetch).mockReturnValue(
    new Promise((resolve) => {
      done = resolve;
    }),
  );
  const view = render(
    <QueryClientProvider client={client}>
      <DockerPower app={target} manage />
      <DockerPower app={{ ...app, id: 'dns', name: 'DNS', powerKey: 'other' }} />
    </QueryClientProvider>,
  );
  const button = view.getByRole('button', { name: `${label} Photos` });
  fireEvent.click(button);
  await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('true'));
  expect(button.querySelector('.docker-busy')).toBeTruthy();
  expect(view.container.querySelectorAll('.docker-busy')).toHaveLength(1);
  expect(view.getByRole('button', { name: 'Stop DNS' }).hasAttribute('disabled')).toBe(false);
  fireEvent.click(button);
  expect(dashboardFetch).toHaveBeenCalledTimes(1);
  expect(dashboardFetch).toHaveBeenCalledWith(
    '/api/docker-apps/photos/power',
    expect.objectContaining({ body: JSON.stringify({ action: label.toLowerCase(), powerKey: 'test' }) }),
  );
  done(Response.json(app));
  await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  expect(button.querySelector('.docker-busy')).toBeNull();
  client.clear();
});
it('says why Docker refused', async () => {
  const client = new QueryClient();
  vi.mocked(dashboardFetch).mockResolvedValue(
    Response.json({ message: 'Docker could not stop the whole app. Port 8080 is already in use.' }, { status: 503 }),
  );
  const view = render(
    <QueryClientProvider client={client}>
      <DockerPower app={app} />
    </QueryClientProvider>,
  );
  fireEvent.click(view.getByRole('button', { name: 'Stop Photos' }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Docker could not stop the whole app. Port 8080 is already in use.'));
  client.clear();
});
it('shows readings and only fetches logs for the selected container on demand', async () => {
  const client = new QueryClient();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.mocked(dashboardFetch).mockResolvedValue(Response.json({ text: 'ready for photos' }));
  const view = render(
    <QueryClientProvider client={client}>
      <DockerManagement app={app} onClose={() => {}} />
    </QueryClientProvider>,
  );
  expect(view.getByText('2.5%')).toBeTruthy();
  expect(view.getByText('1.0 MiB')).toBeTruthy();
  expect(dashboardFetch).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole('button', { name: 'View logs' }));
  await view.findByText('ready for photos');
  expect(dashboardFetch).toHaveBeenCalledWith(
    '/api/docker-apps/photos/logs',
    expect.objectContaining({ body: JSON.stringify({ containerId: 'web', powerKey: 'test' }) }),
  );
  client.clear();
});

it('releases the action and refreshes the inventory if Docker declines a request', async () => {
  const client = new QueryClient();
  client.setQueryData(dockerAppsKey, { apps: [app] });
  const refresh = vi.spyOn(client, 'invalidateQueries');
  vi.mocked(dashboardFetch).mockResolvedValue(Response.json({}, { status: 409 }));
  const view = render(
    <QueryClientProvider client={client}>
      <DockerPower app={app} />
    </QueryClientProvider>,
  );
  const button = view.getByRole('button', { name: 'Stop Photos' });
  fireEvent.click(button);
  const alert = await view.findByRole('alert');
  expect(alert.textContent).toBe('Error');
  expect(alert.closest('button')).toBe(button);
  expect(button.dataset.error).toBe('true');
  expect(button.getAttribute('aria-busy')).toBe('false');
  expect(button.hasAttribute('disabled')).toBe(false);
  expect(refresh).toHaveBeenCalledWith({ queryKey: dockerAppsKey });
  await client.fetchQuery({ queryKey: dockerAppsKey, queryFn: async () => ({ apps: [app] }) });
  await waitFor(() => expect(view.queryByRole('alert')).toBeNull());
  expect(view.getByRole('button', { name: 'Stop Photos' })).toBe(button);
  client.clear();
});

it('keeps Refresh idle during a failed Start and its background check until explicitly clicked', async () => {
  const client = new QueryClient();
  const inventory = { apps: [{ ...app, running: 0, containers: app.containers.map((item) => ({ ...item, state: 'exited' })) }] };
  client.setQueryData(dockerAppsKey, inventory);
  const background = Promise.withResolvers<Response>();
  const manual = Promise.withResolvers<Response>();
  vi.mocked(dashboardFetch)
    .mockResolvedValueOnce(Response.json({}, { status: 409 }))
    .mockReturnValueOnce(background.promise)
    .mockReturnValueOnce(manual.promise);
  const view = render(
    <QueryClientProvider client={client}>
      <DockerAppsSection />
    </QueryClientProvider>,
  );
  const refresh = view.getByRole('button', { name: 'Refresh' });
  fireEvent.click(view.getByRole('button', { name: 'Start Photos' }));
  await view.findByRole('alert');
  expect(client.isFetching({ queryKey: dockerAppsKey })).toBe(1);
  expect(refresh.hasAttribute('disabled')).toBe(false);
  expect(refresh.querySelector('.docker-busy')).toBeNull();
  fireEvent.click(refresh);
  expect(refresh.hasAttribute('disabled')).toBe(true);
  expect(refresh.querySelector('.docker-busy')).toBeTruthy();
  await waitFor(() => expect(view.queryByRole('alert')).toBeNull());
  manual.resolve(Response.json(inventory));
  await waitFor(() => expect(refresh.hasAttribute('disabled')).toBe(false));
  expect(refresh.querySelector('.docker-busy')).toBeNull();
  background.resolve(Response.json(inventory));
  client.clear();
});

it('clears a failed restart after three seconds without affecting Stop', async () => {
  const client = new QueryClient();
  vi.useFakeTimers();
  try {
    vi.mocked(dashboardFetch).mockRejectedValue(new Error('offline'));
    const view = render(
      <QueryClientProvider client={client}>
        <DockerPower app={app} manage />
      </QueryClientProvider>,
    );
    const restart = view.getByRole('button', { name: 'Restart Photos' });
    fireEvent.click(restart);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(view.getByRole('alert').closest('button')).toBe(restart);
    expect(view.getByRole('button', { name: 'Stop Photos' }).hasAttribute('data-error')).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(view.queryByRole('alert')).toBeNull();
    expect(view.getByRole('button', { name: 'Restart Photos' })).toBe(restart);
  } finally {
    client.clear();
    vi.useRealTimers();
  }
});

it('focuses the chosen Docker card once, even if another app has the same name', async () => {
  const client = new QueryClient();
  const apps = [
    app,
    { ...app, id: 'second', powerKey: 'other', running: 0, containers: app.containers.map((item) => ({ ...item, state: 'exited' })) },
  ];
  const scroll = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scroll;
  try {
    vi.mocked(dashboardFetch).mockImplementation(async () => Response.json({ apps }));
    const view = render(
      <QueryClientProvider client={client}>
        <DockerAppsSection target="#docker-second" filters={{ search: 'Photos', category: '', sort: 'az' }} />
      </QueryClientProvider>,
    );
    const card = (await view.findByRole('button', { name: 'Start Photos' })).closest('li');
    expect(document.activeElement).toBe(card);
    expect(scroll).toHaveBeenCalledTimes(1);
    await act(async () => {
      await client.invalidateQueries({ queryKey: dockerAppsKey });
    });
    expect(scroll).toHaveBeenCalledTimes(1);
  } finally {
    HTMLElement.prototype.scrollIntoView = original;
    client.clear();
  }
});

it('opens each independent web port as its own app window', () => {
  const client = new QueryClient();
  const webUrls = ['http://10.0.0.2:8123/', 'https://10.0.0.2:8443/'];
  client.setQueryData(dockerAppsKey, { apps: [{ ...app, webUrls }] });
  const view = render(
    <QueryClientProvider client={client}>
      <DockerAppsSection />
    </QueryClientProvider>,
  );
  for (const launchUrl of webUrls) {
    fireEvent.click(view.getByRole('button', { name: `Open Photos at ${launchUrl}` }));
    expect(openApp).toHaveBeenLastCalledWith({ urn: `docker:photos:${new URL(launchUrl).port}`, name: 'Photos', launchUrl });
  }
  client.clear();
});

it('opens the private address of every web port through Tailscale and never an address of the local network', () => {
  const client = new QueryClient();
  client.setQueryData(dockerAppsKey, { apps: [{ ...app, webUrls: ['http://10.0.0.2:8123/', 'http://10.0.0.2:9000/'] }] });
  const launchUrl = 'https://server.example.ts.net:8123/';
  access.value = {
    restricted: true,
    checking: true,
    status: { mode: 'tailscale' },
    apps: new Map([
      ['docker:photos:8123', { state: 'ready', url: launchUrl }],
      ['docker:photos:9000', { state: 'unavailable', url: null }],
      ['docker:photos-2:8124', { state: 'ready', url: 'https://server.example.ts.net:8124/' }],
    ]),
  };
  const view = render(
    <QueryClientProvider client={client}>
      <DockerAppsSection />
    </QueryClientProvider>,
  );
  const buttons = view.getAllByRole('button', { name: /^Open Photos at/ });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0] as HTMLElement);
  expect(openApp).toHaveBeenCalledWith({ urn: 'docker:photos:8123', name: 'Photos', launchUrl });
  client.clear();
});
