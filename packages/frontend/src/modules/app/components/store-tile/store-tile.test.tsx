import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import type { AppInfoSimple } from '@/types/app.types';
import { StorePreviewContext, type StorePreview } from '../../pages/store-preview-context';
import { StoreTile } from './store-tile';

const app = {
  urn: 'activepieces:runtipi',
  name: 'Activepieces',
  short_desc: '',
  categories: [],
  created_at: 0,
  available: true,
  deprecated: false,
  sources: [
    { urn: 'activepieces:runtipi', store: 'runtipi' },
    { urn: 'activepieces:umbrel', store: 'Umbrel' },
  ],
} as unknown as AppInfoSimple;
const render = (selectedUrn: string | null) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <StorePreviewContext.Provider value={{ split: true, selectedUrn } as StorePreview}>
        <StoreTile app={app} isLoading={false} catalogueRow quickInstall onInstall={() => undefined} />
      </StorePreviewContext.Provider>
    </MemoryRouter>,
  );

test('offers no quick install while the open page shows the app from another store', () => {
  for (const urn of [null, 'other:runtipi', 'activepieces:runtipi']) expect(render(urn)).toContain('Install Activepieces');
  const html = render('activepieces:umbrel');
  expect(html).not.toContain('Install Activepieces');
  expect(html).toContain('aria-expanded="true"');
});
