import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import toast from 'react-hot-toast';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { ContainerReading } from '@runtipi/common/schemas/container-telemetry';
import { AppLaunchModeChoice } from '@/desktop/app-launch-mode-choice';
import { RouteSurface } from '@/desktop/route-surface';
import { AppStatus } from '@/modules/app/components/app-status/app-status';
import { AppTile } from '@/modules/app/components/app-tile/app-tile';
import { LinkTile } from '@/modules/app/components/link-tile/link-tile';
import { expectStates, part, parts, shows } from '@/tests/theme-parts';
import type { AppStatus as Status } from '@/types/app.types';
import { CodeEditor } from './code-editor/code-editor';
import { ContainerResources } from './container-resources/container-resources';
import { DockerHealth } from './docker-health/docker-health';
import { EmptyPage } from './empty-page/empty-page';
import { ErrorPage } from './error/error-page';
import { GuestHeader } from './header/guest-header';
import { InstalledVersions } from './installed-versions/installed-versions';
import { BaseDashboardLayout } from './layouts/dashboard/base-dashboard-layout';
import { LogsTerminal } from './logs-terminal/logs-terminal';
import { Markdown } from './markdown/markdown';
import { MetricPlot } from './metric-chart/metric-plot';
import { NearbyResult } from './nearby-servers/nearby-servers';
import { AppNotification } from './notifications/app-notification';
import { OrbisToaster, SystemPrompt } from './notifications/orbis-toaster';
import { AnimatedNotificationCards } from './notifications/orbis-toaster-tray';
import { RecoveryProgressBar } from './recovery-progress/recovery-progress';
import { UpdateStages } from './recovery-progress/update-stages';

const { preferences, containers } = vi.hoisted(() => ({
  preferences: { value: {} as Record<string, unknown> },
  containers: { value: [] as unknown[] },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/desktop/preferences', async (load) => {
  const module = await load<typeof import('@/desktop/preferences')>();
  preferences.value = module.defaultDesktopPreferences as unknown as Record<string, unknown>;
  const display = () => ({ preferences: preferences.value, resolvedMode: 'dark', update: () => undefined });
  return { ...module, useDesktopDisplay: display, useDesktopPreferences: display };
});
vi.mock('@/desktop/wallpaper', () => ({ DesktopWallpaper: () => null }));
vi.mock('@/desktop/motion-preferences', () => ({ useReducedMotion: () => true, useReducedTransparency: () => true }));
vi.mock('@/modules/interface-theme/theme-sound-events', () => ({ publishThemeSound: () => {} }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: true } }) }));
vi.mock('@/desktop/containers', () => ({
  useContainerTelemetry: () => ({ data: { available: true, sampledAt: '2026-01-01T00:00:00Z', omitted: 0, containers: containers.value } }),
}));

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', () => Promise.reject(new Error('Tests are offline.')));
});
afterEach(() => {
  cleanup();
  toast.remove();
});

const within = (children: ReactNode) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter>{children}</MemoryRouter>
  </QueryClientProvider>
);

it('notification with its icon, text and close button', () => {
  const view = render(within(<OrbisToaster />));
  act(() => void toast('Saved', { id: 'a' }));
  expect(view.container.contains(part('notification'))).toBe(false);
  expectStates('notification', part('notification'));
  expect(part('notification.icon').querySelector('svg')).toBeTruthy();
  expect(part('notification.text').textContent).toBe('Saved');
  act(() => void toast.success('Saved', { id: 'a' }));
  expectStates('notification', part('notification'), 'success');
  act(() => void toast.error('Not saved', { id: 'a' }));
  expectStates('notification', part('notification'), 'error');
  act(() => void toast('Battery low', { id: 'a', ariaProps: { role: 'alert', 'aria-live': 'assertive' } }));
  fireEvent.click(part('notification.close'));
  expect(parts('notification').filter((card) => card.dataset.notificationId === 'a')).toHaveLength(0);
});

it('notification with the choices of a prompt', () => {
  const nothing = () => undefined;
  render(
    <OrbisToaster>
      <SystemPrompt message="Restart now?" disabled={false} confirmLabel="Restart" cancelLabel="Later" onCancel={nothing} onConfirm={nothing} />
    </OrbisToaster>,
  );
  expect(parts('button', part('notification.actions')).map((button) => button.getAttribute('aria-label'))).toEqual(['Later', 'Restart']);
  expect(parts('notification.close')).toHaveLength(0);
});

it('names the animated notifications like the still ones', () => {
  const nothing = () => undefined;
  const card = (type: 'error' | 'success', role: 'status' | 'alert') =>
    within(
      <AnimatedNotificationCards
        prompt={{ message: 'Restart now?', disabled: false, confirmLabel: 'Restart', cancelLabel: 'Later', onCancel: nothing, onConfirm: nothing }}
        promptId="prompt"
        visibleToasts={[
          {
            type,
            id: 'a',
            message: 'Text',
            pauseDuration: 0,
            removeDelay: 0,
            createdAt: 0,
            visible: true,
            dismissed: false,
            height: 0,
            position: 'top-right',
            ariaProps: { role, 'aria-live': 'polite' },
          },
        ]}
        reducedMotion
        onHoverStart={nothing}
        onHoverEnd={nothing}
        onDismiss={nothing}
        onDismissPrompt={nothing}
      />,
    );
  const view = render(card('error', 'status'));
  const [prompt, message] = parts('notification');
  if (!prompt || !message) throw new Error('A prompt and a message belong here.');
  expectStates('notification', prompt);
  expect(parts('button', part('notification.actions', prompt))).toHaveLength(2);
  expectStates('notification', message, 'error');
  expect(part('notification.text', message).textContent).toBe('Text');
  expect(part('notification.icon', message).querySelector('svg')).toBeTruthy();
  expect(part('notification.close', message).tagName).toBe('BUTTON');
  view.rerender(card('success', 'status'));
  expectStates('notification', message, 'success');
  view.rerender(card('success', 'alert'));
  expectStates('notification', message, 'warning');
});

it('notification.title only when a reason follows', () => {
  const card = (reason?: string) =>
    within(
      <AppNotification
        message={() => 'Not installed'}
        reason={reason}
        event="install_error"
        urn="a:b"
        path="/apps/b/a"
        addresses={{}}
        onDismiss={() => undefined}
      />,
    );
  const view = render(card('No space'));
  expect(part('notification.title').textContent).toBe('Not installed');
  expect(part('notification.text').textContent).toBe('No space');
  expect(part('button.label', part('notification.actions')).textContent).toBe('View tasks');
  view.rerender(card());
  expect(parts('notification.title')).toHaveLength(0);
  expect(part('notification.text').textContent).toBe('Not installed');
});

it('empty', () => {
  render(within(<EmptyPage title="Nothing here" />));
  expect(part('empty')).toBe(part('card'));
});

it('facts of the installed versions', () => {
  render(<InstalledVersions runtipi="4.13" host={{ docker: '29' }} />);
  expect(part('facts').tagName).toBe('DL');
  expect(parts('facts.name').map((name) => name.textContent)).toContain('Docker');
  expect(parts('facts.value').map((value) => value.textContent)).toContain('29');
});

it('desktop, section and facts of the error page', () => {
  render(<ErrorPage error={new Error('Broken')} onReset={() => undefined} />);
  expect(part('desktop').contains(part('section'))).toBe(true);
  expect(part('section.title').textContent).toBe('Unable to load this page');
  expect(parts('facts.value').at(-1)?.textContent).toBe('Broken');
});

const reading = (changes: Partial<ContainerReading>): ContainerReading =>
  ({
    id: 'one',
    name: 'one',
    appUrn: 'one:store',
    state: 'running',
    health: 'healthy',
    statsAvailable: true,
    cpuPercent: 5,
    memoryBytes: 1024,
    memoryLimitBytes: 2048,
    receivedBytes: 1,
    transmittedBytes: 1,
    blockReadBytes: 1,
    blockWriteBytes: 1,
    ...changes,
  }) as ContainerReading;

it('status, status.icon and status.label of a container', () => {
  const health = (changes: Partial<ContainerReading>) => (
    <DockerHealth appUrn="one:store" telemetry={{ available: true, containers: [reading(changes)] }} />
  );
  const view = render(health({}));
  expectStates('status', part('status'), 'running');
  expect(part('status.icon').tagName).toBe('I');
  expect(part('status.label').textContent).toContain('Healthy');
  view.rerender(health({ health: 'starting' }));
  expectStates('status', part('status'), 'busy');
  view.rerender(health({ state: 'exited' }));
  expectStates('status', part('status'), 'stopped');
  view.rerender(health({ state: 'paused' }));
  expectStates('status', part('status'), 'paused');
  view.rerender(health({ health: 'unhealthy' }));
  expectStates('status', part('status'), 'failed');
});

it('status of an app', () => {
  const view = render(<AppStatus status="running" />);
  expectStates('status', part('status'), 'running');
  expect(part('status.label').textContent).toBe('APP_STATUS_RUNNING');
  view.rerender(<AppStatus status="stopped" />);
  expectStates('status', part('status'), 'stopped');
  view.rerender(<AppStatus status={'updating' as Status} />);
  expectStates('status', part('status'), 'busy');
});

it('app, app.icon, app.label and app.detail', () => {
  const info = { urn: 'one:store', name: 'One', short_desc: 'An app', deprecated: false } as never;
  const tile = (status: Status) => <AppTile info={info} status={status} updateAvailable />;
  const view = render(tile('running'));
  expectStates('app', part('app'), 'running');
  expect(part('app.icon').tagName).toBe('IMG');
  expect(part('app.label').textContent).toBe('One');
  expect(part('app.detail').textContent).toBe('An app');
  view.rerender(tile('stopped'));
  expectStates('app', part('app'), 'stopped');
  view.rerender(tile('updating' as Status));
  expectStates('app', part('app'), 'busy');
  view.rerender(<AppTile info={info} status="running" updateAvailable={false} selected />);
  expectStates('app', part('app'), 'selected', 'running');
});

it('app and its status show the same state', () => {
  const info = { urn: 'one:store', name: 'One', short_desc: 'An app', deprecated: false } as never;
  const states = (...changes: Partial<ContainerReading>[]) => {
    const data = { available: true, containers: changes.map(reading) } as never;
    const view = render(<AppTile info={info} status="running" updateAvailable={false} docker={{ data, stale: false }} />);
    const seen = [part('app'), part('status')].map((element) =>
      (['running', 'stopped', 'paused', 'failed', 'warning'] as const).filter((state) => shows(element, state)).join(' '),
    );
    view.unmount();
    return seen;
  };
  expect(states({})).toEqual(['running', 'running']);
  expect(states({ health: 'unhealthy' })).toEqual(['failed', 'failed']);
  expect(states({}, { state: 'exited' })).toEqual(['warning', 'warning']);
  expect(states({ state: 'exited' })).toEqual(['stopped', 'stopped']);
  expect(states({ state: 'paused' })).toEqual(['paused', 'paused']);
});

it('app of a link, whose menu can delete it', () => {
  render(within(<LinkTile link={{ id: 1, title: 'Router', description: 'At home', url: 'https://router.test', iconUrl: null } as never} />));
  expect(part('app.label').textContent).toBe('Router');
  expect(part('app.icon').tagName).toBe('IMG');
  fireEvent.contextMenu(part('app'));
  expect(parts('menu.item').map((entry) => shows(entry, 'danger'))).toEqual([false, true]);
});

it('list, list.item, meter, meter.bar and the filters of the containers', () => {
  containers.value = [reading({}), reading({ id: 'two', name: 'two', state: 'exited', cpuPercent: 0 })];
  render(within(<ContainerResources />));
  expect(part('section').contains(part('section.title'))).toBe(true);
  const [one, two] = parts('list.item', part('list'));
  if (!one || !two) throw new Error('Two containers belong in the list.');
  expectStates('list.item', one, 'running');
  expectStates('list.item', two, 'stopped');
  expect(part('list.item.label', one).textContent).toBe('one');
  expect(part('status', part('list.item.detail', one)).textContent).toBe('Healthy');
  expect(parts('facts.name', part('facts', one)).map((name) => name.textContent)).toEqual(['CPU', 'Memory']);
  expect(parts('facts.value', part('facts', one))).toHaveLength(2);
  expect(part('meter.bar', part('meter', one)).style.width).toBe('100%');
  expect(part('field').getAttribute('type')).toBe('search');
  const all = parts('button').find((button) => button.textContent?.startsWith('All'));
  if (!all) throw new Error('The filter is missing.');
  expect(shows(all, 'selected')).toBe(true);
  expect(part('button.label', all).textContent).toBe('All');
  fireEvent.change(part('field'), { target: { value: 'nothing like it' } });
  expect(part('empty').textContent).toContain('No containers match');
});

it('names a server that was found nearby', () => {
  render(
    <ul>
      <NearbyResult item={{ id: 'abcdefgh', kind: 'verified', origin: 'https://b.test' } as never} disabled={false} onSelect={() => undefined} />
    </ul>,
  );
  expect(part('list.item.label', part('list.item')).textContent).toBe('Orbis abcdef');
  expect(part('list.item.detail').textContent).toBe('https://b.test');
});

it('list.item of the current update stage is selected', () => {
  const current = () => parts('list.item', part('list')).findIndex((stage) => shows(stage, 'selected'));
  const view = render(<UpdateStages phase="preparing" />);
  expect(current()).toBe(0);
  view.rerender(<UpdateStages phase="restarting" />);
  expect(current()).toBe(4);
});

it('progress and progress.bar', () => {
  const view = render(<RecoveryProgressBar label="Download" percentage={40} />);
  expectStates('progress', part('progress'));
  expect(part('progress').contains(part('progress.bar'))).toBe(true);
  view.rerender(<RecoveryProgressBar label="Download" />);
  expectStates('progress', part('progress'), 'busy');
  expect(part('progress').contains(part('progress.bar'))).toBe(true);
});

it('graph with its tooltip', () => {
  const at = '2026-01-01T00:00:00Z';
  const point = { at, until: at, intervalSeconds: 10, samples: 1, value: { average: 5, peak: 6, samples: 1 } };
  render(<MetricPlot history={{ from: at, to: '2026-01-01T01:00:00Z', points: [point] }} unit="percent" label="CPU" color="red" />);
  expect(part('graph').querySelector('svg')).toBeTruthy();
  expect(part('tooltip').textContent).toContain('5.0%');
});

it('log, log.line and the switches above it', () => {
  render(
    <LogsTerminal
      logs={[
        { id: 1, text: 'one' },
        { id: 2, text: 'two' },
      ]}
      maxLines={10}
      onMaxLinesChange={() => undefined}
    />,
  );
  expect(parts('log.line', part('log')).map((line) => line.textContent)).toEqual(['one', 'two']);
  const [follow, wrap] = parts('switch');
  if (!follow || !wrap) throw new Error('Two switches belong here.');
  expectStates('switch', follow, 'checked');
  expectStates('switch', wrap);
  fireEvent.click(wrap);
  expectStates('switch', wrap, 'checked');
  expect(parts('form.row')).toHaveLength(3);
  expect(part('field').getAttribute('type')).toBe('number');
});

it('link, code, divider and tables in formatted text', () => {
  render(<Markdown className="" content={'[Site](https://a.test)\n\n---\n\n| A |\n| --- |\n| 1 |\n\n```\nrun\n```\n\n<b part="login">x</b>'} />);
  expect(part('link').getAttribute('href')).toBe('https://a.test');
  expect(part('divider').tagName).toBe('HR');
  expect(part('table').contains(part('table.head'))).toBe(true);
  expect(parts('table.cell').map((cell) => cell.textContent)).toEqual(['A', '1']);
  expect(parts('row')).toHaveLength(1);
  expect(part('code').textContent).toBe('run\n');
  expect(parts('login')).toHaveLength(0);
});

it('field for an editor, code for text that can only be read', () => {
  const view = render(<CodeEditor label="Compose" value="a: 1" />);
  expect(part('field').querySelector('[aria-label="Compose"]')).toBeTruthy();
  view.rerender(<CodeEditor label="Compose" value="a: 1" readOnly />);
  expect(parts('field')).toHaveLength(0);
  expect(part('code').textContent).toContain('a: 1');
});

it('form, form.hint and radio', () => {
  const view = render(<AppLaunchModeChoice value="window" onChange={() => undefined} />);
  const on = () => parts('radio', part('form')).map((choice) => shows(choice, 'checked'));
  expect(on()).toEqual([true, false]);
  expect(parts('form.row').map((row) => part('form.label', row).textContent)).toEqual(['Window layout', 'Open apps in new tabs']);
  expect(parts('form.hint')).toHaveLength(3);
  view.rerender(<AppLaunchModeChoice value="tab" onChange={() => undefined} />);
  expect(on()).toEqual([false, true]);
});

it('page.header with its pieces and page.actions', () => {
  const page = (
    <RouteSurface label="Settings" icon={<i />} section="/settings">
      Contents
    </RouteSurface>
  );
  render(<RouterProvider router={createMemoryRouter([{ path: '/', element: page }])} />);
  const header = part('page.header');
  expect(part('page.header.label', header).textContent).toBe('Settings');
  expect(part('page.header.icon', header).querySelector('i')).toBeTruthy();
  expect(header.contains(part('page.header.detail')) && header.contains(part('page.actions'))).toBe(true);
});

it('desktop, taskbar, tray and tray.item for guests', () => {
  render(within(<BaseDashboardLayout header={<GuestHeader />}>Apps</BaseDashboardLayout>));
  expect(part('desktop').contains(part('taskbar'))).toBe(true);
  expect(parts('tray.item', part('tray')).map((entry) => part('tray.item.icon', entry).tagName)).toEqual(['svg', 'svg', 'svg']);
  expect(screen.getByText('Apps')).toBeTruthy();
});
