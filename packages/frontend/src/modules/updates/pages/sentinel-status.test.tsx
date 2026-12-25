import { expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { SentinelStatus } from './sentinel-status';
import { SentinelStatusError, type SentinelStatus as Status, sentinelStatusOptions } from '../sentinel-status';

const healthy: Status = { available: true, installedVersion: '0.1.0-dev.11', availableVersion: null, state: 'healthy' };

type RenderOptions = {
  value?: Status;
  error?: Error;
  active?: boolean;
};

function render({ value, error, active = true }: RenderOptions = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const options = sentinelStatusOptions(active);
  if (value) client.setQueryData(options.queryKey, value);
  if (error) client.getQueryCache().build(client, { queryKey: options.queryKey }).setState({ status: 'error', error });
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SentinelStatus active={active} />
    </QueryClientProvider>,
  );
  client.clear();
  return markup;
}

test('the system sections span the page and only the wide release overview splits into columns', async () => {
  const css = await Bun.file(new URL('./updates.css', import.meta.url)).text();
  expect(css).toMatch(/\.desktop-updates-grid\s*\{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\);/);
  expect(css).toMatch(/\.desktop-release-overview\s*\{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\);/);
  expect(css).toMatch(
    /@container updates-page \(min-width: 49rem\)\s*\{\s*\.desktop-release-overview:has\(\.desktop-updates-release\)\s*\{\s*grid-template-columns: minmax\(19rem, 35%\) minmax\(0, 1fr\)/,
  );
});

test('shows the independently reported version and service status in a labelled definition list', () => {
  const markup = render({ value: healthy });
  expect(markup).toContain('>Sentinel</h2>');
  expect(markup).toContain('aria-label="Sentinel status"');
  expect(markup).toContain('<dd part="facts.value">0.1.0-dev.11</dd>');
  expect(markup).toContain('<output part="status">Running</output>');
  expect(markup).not.toContain('<button');
  expect(markup).not.toContain('Available version');
  expect(markup).not.toContain('Up to date');
});

test('missing observations remain unknown rather than claiming the service is absent or healthy', () => {
  const markup = render({ value: { available: false, installedVersion: null, availableVersion: null, state: 'unknown' } });
  expect(markup).toContain('<dd part="facts.value">Not reported</dd>');
  expect(markup).toContain('<output part="status">Status unavailable</output>');
  expect(markup).not.toContain('Not installed');
  expect(markup).not.toContain('Running');
});

test('failed refreshes replace cached health with an explicit error and hide private diagnostics', () => {
  const markup = render({ value: healthy, error: new Error('/private/runtime/diagnostic') });
  expect(markup).toContain(
    '<dt part="facts.name">Status</dt><dd part="facts.value"><span part="status" data-level="error" role="alert">Sentinel status could not be read.</span></dd>',
  );
  expect(markup).not.toContain('<output part="status">Status unavailable</output>');
  expect(markup).not.toContain('Running');
  expect(markup).not.toContain('0.1.0-dev.11');
  expect(markup).not.toContain('/private');
  expect(render({ error: new SentinelStatusError(401) })).toContain('Sign in again to read Sentinel status.');
});

test('loading and inactive states retain the status labels without a manual refresh control', () => {
  const markup = render({ active: false });
  expect(markup).toContain('<dd part="facts.value">Reading…</dd>');
  expect(markup).toContain('<output part="status" data-status="busy">Checking…</output>');
  expect(markup).not.toContain('<button');
});

test('an available version is shown only when it was actually reported', () => {
  const markup = render({ value: { ...healthy, availableVersion: '0.2.0-beta.1' } });
  expect(markup).toContain('<dt part="facts.name">Available version</dt>');
  expect(markup).toContain('<dd part="facts.value">0.2.0-beta.1</dd>');
  expect(markup).not.toContain('Install update');
});

test('the Sentinel card keeps the Host connection and excludes recovery controls', () => {
  const client = new QueryClient();
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SentinelStatus active>
        <h3>System connection</h3>
      </SentinelStatus>
    </QueryClientProvider>,
  );
  client.clear();
  expect(markup).toContain('System connection');
  expect(markup).not.toContain('>Recovery</h3>');
  expect(markup).not.toContain('Open Sentinel');
});
