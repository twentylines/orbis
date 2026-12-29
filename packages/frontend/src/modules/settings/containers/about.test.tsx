import { expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { appContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { AppContextProvider } from '@/context/app-context';
import { installedOrbisBuildOptions } from '@/desktop/orbis-release';
import { telemetryQueryKey } from '@/desktop/telemetry';
import { WindowVisibilityContext } from '@/desktop/window-visibility';
import { type SentinelStatus, sentinelStatusOptions } from '@/modules/updates/sentinel-status';
import { About } from './about';

const installed = { osName: 'Ubuntu 24.04.4 LTS', osVersion: '24.04', dockerVersion: '29.2.1' };
const sentinel: SentinelStatus = {
  available: true,
  installedVersion: '0.8.5',
  availableVersion: '0.9.0',
  state: 'healthy',
};

function render({
  software,
  status,
  failure = false,
  operator = false,
  telemetry,
  host,
  sensors,
  consoleReady = false,
  signatureRequiredFrom,
}: {
  software?: { osName: string | null; osVersion: string | null; dockerVersion: string | null };
  status?: SentinelStatus;
  failure?: boolean;
  operator?: boolean;
  telemetry?: object;
  host?: object;
  sensors?: object;
  consoleReady?: boolean;
  signatureRequiredFrom?: string;
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(appContextQueryKey(), { user: { id: 7, operator }, version: { current: '4.10.1' } });
  client.setQueryData(installedOrbisBuildOptions().queryKey, {
    version: 'v0.9.15-beta.26121202',
    name: 'Orbis Preview',
    commit: '0123456789abcdef',
    imageDigest: `sha256:${'a'.repeat(64)}`,
    runtipiCompatibility: '4.10.1',
  });
  if (consoleReady)
    client.setQueryData(['orbis-host-update-status'], {
      available: true,
      capabilities: ['sentinel-console.v1', 'sentinel-cli.v1'],
      publisherSignatureRequiredFrom: signatureRequiredFrom,
    });
  const sentinelKey = sentinelStatusOptions(true).queryKey;
  const softwareKey = ['orbis-installed-software'];
  if (status) client.setQueryData(sentinelKey, status);
  if (software) client.setQueryData(softwareKey, software);
  if (telemetry) client.setQueryData(telemetryQueryKey, telemetry);
  if (host) client.setQueryData(['host-telemetry', '/api/system/host-telemetry'], host);
  if (sensors) client.setQueryData(['host-sensors', '/api/system/host-sensors'], sensors);
  if (failure)
    for (const queryKey of [softwareKey, sentinelKey])
      client
        .getQueryCache()
        .build(client, { queryKey })
        .setState({ status: 'error', error: new Error('Private source diagnostic') });

  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AppContextProvider>
        <WindowVisibilityContext.Provider value>
          <About />
        </WindowVisibilityContext.Provider>
      </AppContextProvider>
    </QueryClientProvider>,
  );
  client.clear();
  return markup.replace(/ part="[^"]*"/g, '');
}

test('About reports installed Sentinel, OS and Docker alongside the Orbis version and Runtipi base', () => {
  const markup = render({ software: installed, status: sentinel });
  expect(markup).toContain('<h3 id="about-software-title">Installed software</h3>');
  expect(markup).toContain('<dt>Orbis</dt><dd>Preview</dd>');
  expect(markup).toContain('<dt>Runtipi base</dt><dd>4.10.1</dd>');
  expect(markup).toContain('<dt>Sentinel</dt><dd>0.8.5</dd>');
  expect(markup).not.toContain('0.9.0');
  expect(markup).toContain('<dt>Operating system</dt><dd>Ubuntu 24.04.4 LTS</dd>');
  expect(markup).toContain('<dt>Docker</dt><dd>29.2.1</dd>');
});

test('About keeps the build number and omits technical release identifiers', () => {
  const status = { consoleReady: true, signatureRequiredFrom: 'v0.9.14-beta.1' };
  const markup = render({ ...status, operator: true });
  expect(markup).toContain('<dt>Orbis</dt><dd>Preview</dd>');
  expect(markup).toContain('<dt>Build</dt><dd>261212b</dd>');
  expect(markup).not.toContain('<dt>Commit</dt>');
  expect(markup).not.toContain('<dt>Image digest</dt>');
  expect(markup).not.toContain('<dt>Publisher signatures</dt>');
  expect(render(status)).not.toContain('Publisher signatures');
  expect(render({ ...status, operator: true, signatureRequiredFrom: '/private/diagnostic' })).not.toContain('Publisher signatures');
});

test('only operators see reset and the way into Sentinel, whatever the connection', () => {
  const member = render();
  expect(member).not.toContain('setting-sentinel-recovery');
  expect(member).not.toContain('setting-system-reset');
  expect(member).not.toContain('/recovery/');
  const markup = render({ operator: true });
  expect(markup).toContain('Reset accounts and settings, or erase apps and their data too.');
  const resetButton = markup.match(/<button [^>]*data-setting-review="reset-orbis"[^>]*>/)?.[0];
  expect(resetButton).toContain('aria-label="Review reset options"');
  expect(resetButton).not.toContain('title=');
  expect(resetButton).toContain('aria-haspopup="dialog"');
  expect(resetButton).toContain('btn-danger');
  expect(resetButton).toContain('btn-icon');
  const reset = markup.indexOf('>Reset options</h3>');
  expect(reset).toBeGreaterThan(0);
  expect(markup.indexOf('>Recovery</h3>')).toBeGreaterThan(reset);
  expect(markup).toContain('Open Sentinel to repair or restore Orbis.');
  const recoveryLink = markup.match(/<a [^>]*href="\/recovery\/"[^>]*>/)?.[0];
  expect(recoveryLink).toContain('aria-label="Open Sentinel"');
  expect(recoveryLink).not.toContain('title=');
  expect(recoveryLink).toContain('btn-primary');
  expect(recoveryLink).toContain('btn-icon');
  expect(recoveryLink).not.toContain('target=');
});

test('About includes a separately reported OS version and identifies the Docker Desktop host', () => {
  expect(render({ software: { ...installed, osName: 'Debian GNU/Linux', osVersion: '13' } })).toContain(
    '<dt>Operating system</dt><dd>Debian GNU/Linux 13</dd>',
  );
  expect(render({ software: { ...installed, osName: 'Docker Desktop', osVersion: '12' } })).toContain(
    '<dt>Operating system</dt><dd>Docker Desktop (Docker host OS 12)</dd>',
  );
});

test('About distinguishes pending, partial and unavailable software facts', () => {
  const loading = render();
  const failure = render({ software: installed, status: sentinel, failure: true });
  for (const field of ['Sentinel', 'Operating system', 'Docker']) {
    expect(loading).toContain(`<dt>${field}</dt><dd>Reading…</dd>`);
    expect(failure).toContain(`<dt>${field}</dt><dd>Not reported</dd>`);
  }
  expect(failure).not.toContain('Private source diagnostic');
  const partial = render({
    software: { osName: null, osVersion: null, dockerVersion: '29.2.1' },
    status: { ...sentinel, installedVersion: null },
  });
  expect(partial).toContain('<dt>Sentinel</dt><dd>Not reported</dd>');
  expect(partial).toContain('<dt>Operating system</dt><dd>Not reported</dd>');
  expect(partial).toContain('<dt>Docker</dt><dd>29.2.1</dd>');
  expect(partial).not.toContain('0.9.0');
});

test('a partial hardware response leaves recovery fallback usable', () => {
  const markup = render({ operator: true, telemetry: { available: false }, host: { available: false } });
  expect(markup).toContain('<dt>CPU</dt><dd>Not reported</dd>');
  expect(markup).toContain('<dt>Memory</dt><dd>Not reported</dd>');
  expect(markup).toContain('href="/recovery/"');
});

test('every graphics card has its own line, two of the same model as well', () => {
  const card = (label: string) => ({ label });
  const markup = render({ sensors: { available: true, gpus: [card('GeForce RTX 5080'), card('GeForce RTX 2070'), card('GeForce RTX 2070')] } });
  expect(markup).toContain('<dt>Graphics</dt><dd>GeForce RTX 5080</dd><dd>GeForce RTX 2070</dd><dd>GeForce RTX 2070</dd>');
});

test('About says what kind of memory the server has', () => {
  const memory = { kind: 'DDR5', speed: 6200, ratedSpeed: 6200, installedBytes: 48 * 1024 ** 3, modules: [] };
  const markup = render({ telemetry: { available: true }, host: { available: true, hardware: { cpu: {}, memory } } });
  expect(markup).toContain('<dt>Memory</dt><dd>48 GB DDR5, 6200 MT/s</dd>');
});

test('About keeps attribution and licence terms inside the Licences disclosure for everyone', () => {
  const markup = render({ software: installed });
  expect(markup).toContain('>Licences</span>');
  expect(markup).toContain('class="settings-about-licences" hidden=""');
  expect(markup).toContain('© Orbis and Runtipi contributors');
  expect(markup).toContain('Read licence');
  expect(markup).toContain('https://github.com/twentylines/orbis/blob/main/LICENSE');
  expect(markup).toContain('without warranty');
});
