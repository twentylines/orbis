import { MemoryRouter } from 'react-router';
import { ConfirmationDialog } from './confirmation';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAppQueryClient } from '@/lib/query-client';
import { InstallDialog } from '@/modules/app/components/dialogs/install-dialog/install-dialog';
import { ClusterInstallDialog } from './cluster-install';

const request = vi.hoisted(() => vi.fn());
vi.mock('./cluster', () => ({
  clusterRequest: request,
  useOptionalCluster: () => undefined,
  useCluster: () => ({
    data: {
      role: 'admin',
      servers: [
        { id: 'first', name: 'Hades' },
        { id: 'second', name: 'Styx' },
      ],
    },
  }),
}));
vi.mock('./server-cards', () => ({
  ServerCards: ({ onSelect }: { onSelect: (id: string) => void }) => (
    <button type="button" onClick={() => onSelect('second')}>
      Take Styx
    </button>
  ),
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, values?: { name?: string }) => (key === 'APP_INSTALL_FORM_TITLE' ? `Install ${values?.name}` : key) }),
}));
vi.mock('./preferences', () => ({ useDesktopDisplay: () => ({ preferences: { serverName: 'Here' } }) }));
vi.mock('@/modules/app/helpers/use-app-status', () => ({ useAppStatus: () => ({ setOptimisticStatus: () => undefined }) }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: true } }) }));
vi.mock('@/modules/app/components/install-form/install-form', () => ({
  InstallForm: ({
    formId,
    info,
    onSubmit,
    onDirtyChange,
  }: {
    onDirtyChange?: (dirty: boolean) => void;
    formId: string;
    info: { urn: string };
    onSubmit: (values: object) => void;
  }) => (
    <form
      id={formId}
      data-testid={info.urn}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit({});
      }}
    >
      <input aria-label="Install option" onChange={() => onDirtyChange?.(true)} />
    </form>
  ),
}));

type Source = { urn: string; store: string; installed?: boolean; refusal?: string };
const hoarder = { urn: 'hoarder:runtipi', store: 'runtipi' };
const karakeep = { urn: 'karakeep:umbrel', store: 'Umbrel' };
const source = (urn: string) => ({ appName: urn.split(':')[0], storeUrl: `https://example.com/${urn.split(':')[1]}`, branch: 'main' });
const context = (urn: string, more: object = {}) => ({
  info: { urn, name: urn.startsWith('hoarder') ? 'Hoarder' : 'Karakeep', available: true, deprecated: false, form_fields: [] },
  source: source(urn),
  repository: `${urn}:main`,
  installed: false,
  settings: {},
  ...more,
});
let answer: (server: string, params: URLSearchParams) => object;
const close = vi.fn();
const show = (sources: Source[], client = createAppQueryClient()) =>
  render(
    <QueryClientProvider client={client}>
      <ClusterInstallDialog urn="hoarder:runtipi" sources={sources} serverId="first" name="Hoarder" isOpen onClose={close} />
    </QueryClientProvider>,
  );
const sent = () => request.mock.calls.find(([, method]) => method === 'POST')?.[2]?.payload;

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  answer = (_server, params) => context(params.get('urn') ?? '');
  request.mockImplementation(async (path: string, method?: string) => {
    if (method === 'POST') return { accepted: true, urn: '', requestId: '' };
    const url = new URL(path, 'http://orbis');
    return answer(url.pathname.split('/')[2] ?? '', url.searchParams);
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('takes the title, the form and the repository of the chosen store', async () => {
  const view = show([hoarder, karakeep]);
  fireEvent.click(await view.findByRole('button', { name: 'Umbrel' }));
  await view.findByRole('heading', { name: 'Install Karakeep' });
  fireEvent.submit(await view.findByTestId('karakeep:umbrel'));
  await waitFor(() => expect(sent()).toMatchObject({ urn: 'karakeep:umbrel', repository: 'karakeep:umbrel:main' }));
  expect(sent()).not.toHaveProperty('source');
});

it('sends an older server the reviewed store, because it names no repository', async () => {
  answer = () => context('hoarder:runtipi', { repository: undefined });
  const view = show([]);
  fireEvent.submit(await view.findByTestId('hoarder:runtipi'));
  await waitFor(() => expect(sent()).toMatchObject({ source: source('hoarder:runtipi') }));
});

it('offers no other store when the app is installed there or only one store can install it', async () => {
  const refused = show([hoarder, { ...karakeep, refusal: 'Needs a device.' }]);
  await refused.findByTestId('hoarder:runtipi');
  expect(refused.queryByRole('button', { name: 'Umbrel' })).toBeNull();
  refused.unmount();
  answer = () => context('hoarder:runtipi', { installed: true });
  const view = show([hoarder, karakeep]);
  await view.findByText(/already installed on Hades/);
  expect(view.queryByRole('button', { name: 'Umbrel' })).toBeNull();
});

it('counts the stores of the server that was changed to', async () => {
  let sources: Source[] = [{ urn: 'hoarder:own', store: 'Own' }];
  answer = (server, params) => {
    if (server === 'first') return context(params.get('urn') ?? '');
    return context(params.get('urn') ?? 'hoarder:own', { sources });
  };
  const view = show([hoarder, karakeep]);
  await view.findByTestId('hoarder:runtipi');
  fireEvent.click(view.getByText('Take Styx'));
  await view.findByTestId('hoarder:own');
  expect(view.queryByRole('button', { name: 'Umbrel' })).toBeNull();
  view.unmount();

  sources = [...sources, { urn: 'karakeep:big', store: 'Big' }];
  const second = show([hoarder, karakeep]);
  await second.findByTestId('hoarder:runtipi');
  fireEvent.click(second.getByText('Take Styx'));
  fireEvent.click(await second.findByRole('button', { name: 'Big' }));
  fireEvent.submit(await second.findByTestId('karakeep:big'));
  await waitFor(() => expect(sent()).toMatchObject({ urn: 'karakeep:big' }));
});

it('trusts the stores of the server over the list, and offers no second copy', async () => {
  answer = () => context('hoarder:runtipi', { sources: [hoarder, { ...karakeep, installed: true }] });
  const view = show([hoarder, karakeep]);
  await view.findByText(/already installed on Hades/);
  expect(view.queryByTestId('hoarder:runtipi')).toBeNull();
  expect(view.queryByRole('button', { name: 'Umbrel' })).toBeNull();
  expect(view.container.ownerDocument.querySelector('button[type=submit]')).toBeNull();
});

it.each([
  { first: { repository: 'a:main' }, second: { repository: 'b:main' } },
  { first: { repository: undefined }, second: { repository: undefined, source: { ...source('hoarder:runtipi'), branch: 'other' } } },
])('closes an open form when another store took its place: $first', async ({ first, second }) => {
  const client = createAppQueryClient();
  answer = () => context('hoarder:runtipi', first);
  const view = show([], client);
  await view.findByTestId('hoarder:runtipi');
  await client.refetchQueries();
  expect(close).not.toHaveBeenCalled();
  answer = () => context('hoarder:runtipi', second);
  await client.refetchQueries();
  await waitFor(() => expect(close).toHaveBeenCalled());
});

it('closes the form of this server as well, and starts afresh when it is opened again', async () => {
  const client = createAppQueryClient();
  const dialog = (isOpen: boolean, repository: string) => (
    <QueryClientProvider client={client}>
      <InstallDialog info={context('hoarder:runtipi').info as never} isOpen={isOpen} repository={repository} onClose={close} />
    </QueryClientProvider>
  );
  const view = render(dialog(true, 'a:main'));
  view.rerender(dialog(true, 'a:main'));
  expect(close).not.toHaveBeenCalled();
  view.rerender(dialog(true, 'b:main'));
  expect(close).toHaveBeenCalledTimes(1);
  view.rerender(dialog(false, 'b:main'));
  view.rerender(dialog(true, 'b:main'));
  expect(close).toHaveBeenCalledTimes(1);
});

it('keeps an edited local install form when Escape is declined', async () => {
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={createAppQueryClient()}>
        <InstallDialog info={context('hoarder:runtipi').info as never} isOpen onClose={close} />
        <ConfirmationDialog />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  const field = await view.findByLabelText('Install option');
  fireEvent.change(field, { target: { value: 'draft' } });
  fireEvent.keyDown(field, { key: 'Escape' });
  fireEvent.click(await view.findByRole('button', { name: 'Keep editing' }));
  expect(close).not.toHaveBeenCalled();
  expect(view.getByLabelText('Install option')).toHaveProperty('value', 'draft');
});

it('keeps the form until the other server has answered', async () => {
  let release: (value: object) => void = () => undefined;
  answer = (server, params) => {
    if (server === 'first') return context(params.get('urn') ?? '');
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const view = render(
    <QueryClientProvider client={createAppQueryClient()}>
      <MemoryRouter>
        <ConfirmationDialog />
        <ClusterInstallDialog urn="hoarder:runtipi" serverId="first" name="Hoarder" isOpen onClose={close} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.change(await view.findByLabelText('Install option'), { target: { value: 'mine' } });
  fireEvent.click(view.getByText('Take Styx'));
  expect(view.getByLabelText('Install option').closest('[inert]')).not.toBeNull();
  expect((view.getByRole('button', { name: 'APP_INSTALL_FORM_SUBMIT_INSTALL' }) as HTMLButtonElement).disabled).toBe(true);
  await waitFor(() => expect(request.mock.calls.length).toBeGreaterThan(1));
  release(context('hoarder:runtipi', { installed: true }));
  await view.findByText(/already installed on Styx/);
});
