import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAppQueryClient } from '@/lib/query-client';
import { ClusterInstallDialog } from './cluster-install';

const request = vi.hoisted(() => vi.fn());
vi.mock('./cluster', () => ({
  clusterRequest: request,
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
vi.mock('./cluster-rack', () => ({
  ServerSelector: ({ onSelect }: { onSelect: (id: string) => void }) => (
    <button type="button" onClick={() => onSelect('second')}>
      Take Styx
    </button>
  ),
}));
vi.mock('./preferences', () => ({ useDesktopDisplay: () => ({ preferences: { serverName: 'Here' } }) }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: true } }) }));
vi.mock('@/modules/app/components/install-form/install-form', () => ({
  InstallForm: ({ formId, info, onSubmit }: { formId: string; info: { urn: string }; onSubmit: (values: object) => void }) => (
    <form
      id={formId}
      data-testid={info.urn}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit({});
      }}
    />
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
const show = (sources: Source[]) =>
  render(
    <QueryClientProvider client={createAppQueryClient()}>
      <ClusterInstallDialog urn="hoarder:runtipi" sources={sources} serverId="first" name="Hoarder" isOpen onClose={() => undefined} />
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
  await view.findByText('Install Karakeep');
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
  for (const sources of [
    [hoarder, { ...karakeep, installed: true }],
    [hoarder, { ...karakeep, refusal: 'Needs a device.' }],
  ]) {
    const view = show(sources);
    await view.findByTestId('hoarder:runtipi');
    expect(view.queryByRole('button', { name: 'Umbrel' })).toBeNull();
    view.unmount();
  }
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
