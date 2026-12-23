import { expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { appContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { AppContextProvider } from '@/context/app-context';
import { HostTransferPanel } from './host-transfer-panel';

function render(operator: boolean, embedded = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(appContextQueryKey(), { user: { id: 7, operator } });
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AppContextProvider>
        <HostTransferPanel embedded={embedded} />
      </AppContextProvider>
    </QueryClientProvider>,
  );
  client.clear();
  return markup;
}

test('viewer accounts cannot render transfer controls', () => {
  expect(render(false)).toBe('');
  expect(render(false, true)).toBe('');
});

test('Settings starts receiver-initiated restore without manual source preparation', () => {
  const markup = render(true);
  expect(markup).toContain('>Connect</button>');
  expect(markup).not.toContain('Source options');
  expect(markup).not.toContain('Create code');
  expect(markup).not.toContain('Move to another server');
  expect(markup).not.toContain('Send from this server');
  expect(markup).not.toContain('name="password"');
});
