import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { part } from '@/tests/theme-parts';
import { Layout } from './root';

vi.mock('react-router', async (load) => ({
  ...(await load<typeof import('react-router')>()),
  Links: () => null,
  Meta: () => null,
  Scripts: () => null,
  ScrollRestoration: () => null,
}));
vi.mock('./components/recovery-progress/operation-boundary', () => ({
  OperationBoundary: ({ children }: { children: React.ReactNode }) => children,
}));

it('session is the whole document', () => {
  const page = new DOMParser().parseFromString(renderToStaticMarkup(<Layout>Orbis</Layout>), 'text/html');
  expect(part('session', page)).toBe(page.body);
});
