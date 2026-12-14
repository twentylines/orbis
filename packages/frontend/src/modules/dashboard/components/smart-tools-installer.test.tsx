import { expect, test } from 'bun:test';
import { MemoryRouter } from 'react-router';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SmartToolsInstaller } from './smart-tools-installer';

function markup(missing: boolean, job: object | null = null, external = false) {
  const client = new QueryClient();
  if (external) client.setQueryData(['orbis-host-update-status'], { available: true, capabilities: ['packages.external.v1'] });
  client.setQueryData(['smart-tools-job', 'local'], { available: true, job });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SmartToolsInstaller drivePath="/api/system/drives" missing={missing} visible={false} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test('missing SMART tools offer the official package installation action', () => {
  const html = markup(true);
  expect(html).toContain('Install smartmontools');
  expect(html).toContain('official distribution package');
  expect(html).toContain('btn btn-primary');
  expect(html).not.toContain('disabled=""');
  expect(markup(false)).not.toContain('Install smartmontools');
});

test('real pending package work disables repeat installation and exposes its status', () => {
  const html = markup(true, { id: 'job', kind: 'smart-tools', state: 'running' });
  expect(html).toContain('disabled=""');
  expect(html).toContain('Installing smartmontools');
  expect(html).toContain('Drive health will refresh when installation finishes');
  const unrelated = markup(true, { id: 'job', state: 'running' });
  expect(unrelated).toContain('disabled=""');
  expect(unrelated).toContain('Drive tools will be available to install when system updates finish');
});

test('failed installations offer the system update review without raw diagnostics', () => {
  const html = markup(true, { id: 'job', kind: 'smart-tools', state: 'failed', message: 'APT stopped with an error.' });
  expect(html).toContain('role="alert"');
  expect(html).not.toContain('APT stopped with an error.');
  expect(html).toContain('href="/updates"');
  expect(html).toContain('Review system updates');
  expect(html).toContain('disabled=""');
});

test('externally managed systems do not offer an unsupported installer', () => {
  const html = markup(true, null, true);
  expect(html).toContain('Drive health setup isn’t supported');
  expect(html).not.toContain('<button');
});
