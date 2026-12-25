import { expect, test } from 'bun:test';
import { getAppSourcesQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { AppSource, AppStoreName } from './app-source';

let fact = '';
const render = (sources: { urn: string; store: string; version: string; installed: boolean; refusal?: string }[]) => {
  const client = new QueryClient();
  client.setQueryData(getAppSourcesQueryKey({ path: { urn: 'hoarder:runtipi' } }), { sources });
  const [html = '', name = ''] = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AppSource urn="hoarder:runtipi" />
        <dd>
          <AppStoreName urn="hoarder:runtipi" />
        </dd>
      </MemoryRouter>
    </QueryClientProvider>,
  ).split('<dd>');
  client.clear();
  fact = name.replace('</dd>', '');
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
});

test('leads from a store that cannot install the app to one that can, without a switch', () => {
  const refused = { ...own, refusal: 'This store no longer offers the app.' };
  const html = render([other, refused]);
  expect(html).not.toContain('<button');
  expect(html).toMatch(/<a [^>]*href="\/app-store\/umbrel\/karakeep"[^>]*>Umbrel offers this app\.<\/a>/);
  expect(render([refused, { ...other, refusal: 'Needs an Umbrel service.' }])).toBe('');
});

test('names the store the same in the switch and under Store', () => {
  expect(
    render([
      { ...own, store: 'apps (runtipi)' },
      { ...other, store: 'Apps (umbrel)' },
    ]),
  ).toContain('>Apps (runtipi)<');
  expect(fact).toBe('Apps (runtipi)');
  render([]);
  expect(fact).toBe('Runtipi');
});
