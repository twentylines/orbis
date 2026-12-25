import { expect, test } from 'bun:test';
import { getAppSourcesQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { AppSource } from './app-source';

const render = (sources: { urn: string; store: string; version: string; installed: boolean; refusal?: string }[]) => {
  const client = new QueryClient();
  client.setQueryData(getAppSourcesQueryKey({ path: { urn: 'hoarder:runtipi' } }), { sources });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AppSource urn="hoarder:runtipi" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  client.clear();
  return html;
};
const own = { urn: 'hoarder:runtipi', store: 'runtipi', version: '1', installed: false };
const other = { urn: 'karakeep:umbrel', store: 'Umbrel', version: '2', installed: false };

test('offers a choice of stores only when Orbis can install the app from more than one', () => {
  for (const sources of [[], [own], [own, { ...other, refusal: 'Needs an Umbrel service.' }]]) expect(render(sources)).toBe('');
  const html = render([own, other]);
  expect(html.match(/<button/g)).toHaveLength(2);
  expect(html).toMatch(/aria-pressed="true"[^>]*><span[^>]*>Runtipi</);
  expect(html).toMatch(/aria-pressed="false"[^>]*><span[^>]*>Umbrel</);
  expect(render([{ ...own, refusal: 'This store no longer offers the app.' }, other])).toContain('Umbrel');
});
