import { expect, test } from 'bun:test';
import { getAppSourcesQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { AppSource } from './app-source';

const render = (sources: { urn: string; store: string; version: string; installed: boolean }[]) => {
  const client = new QueryClient();
  client.setQueryData(getAppSourcesQueryKey({ path: { urn: 'hoarder:runtipi' } }), { sources });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AppSource urn="hoarder:runtipi" storeId="runtipi" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  client.clear();
  return html;
};
const own = { urn: 'hoarder:runtipi', store: 'Official', version: '1', installed: false };

test('an app of one store keeps its plain store name, and an app of several stores gets a choice', () => {
  for (const sources of [[], [own]]) expect(render(sources)).toBe('runtipi');
  const html = render([own, { urn: 'karakeep:umbrel', store: 'Umbrel', version: '2', installed: false }]);
  expect(html).toContain('aria-haspopup="menu"');
  expect(html).toContain('Official');
  expect(html).not.toContain('title=');
});
