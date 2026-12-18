import { expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { appContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { AppContextProvider } from '@/context/app-context';
import { installedOrbisBuildOptions } from '@/desktop/orbis-release';
import { telemetryQueryKey } from '@/desktop/telemetry';
import { WindowVisibilityContext } from '@/desktop/window-visibility';
import type { SentinelSecondaryRecoveryStatus } from '@runtipi/common/schemas/sentinel-secondary-recovery-status';
import {
  type SentinelRecoveryAccess,
  type SentinelStatus,
  sentinelRecoveryAccessOptions,
  sentinelSecondaryRecoveryStatusOptions,
  sentinelStatusOptions,
  SentinelStatusError,
} from '@/modules/updates/sentinel-status';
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
  access,
  accessError,
  secondary,
  visible = true,
  secureConnection = true,
  localConnection = false,
  telemetry,
  consoleReady = false,
  signatureRequiredFrom,
}: {
  software?: { osName: string | null; osVersion: string | null; dockerVersion: string | null };
  status?: SentinelStatus;
  failure?: boolean;
  operator?: boolean;
  access?: SentinelRecoveryAccess;
  accessError?: Error;
  secondary?: SentinelSecondaryRecoveryStatus;
  visible?: boolean;
  secureConnection?: boolean;
  localConnection?: boolean;
  telemetry?: object;
  consoleReady?: boolean;
  signatureRequiredFrom?: string;
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(appContextQueryKey(), { user: { id: 7, operator }, version: { current: '4.10.1' } });
  client.setQueryData(installedOrbisBuildOptions().queryKey, {
    version: 'v0.1.2',
    commit: '0123456789abcdef',
    buildNumber: '261212b',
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
  const recoveryKey = sentinelRecoveryAccessOptions(visible).queryKey;
  if (access) client.setQueryData(recoveryKey, access);
  if (accessError) client.getQueryCache().build(client, { queryKey: recoveryKey }).setState({ status: 'error', error: accessError });
  if (secondary) client.setQueryData(sentinelSecondaryRecoveryStatusOptions(visible).queryKey, secondary);
  if (failure)
    for (const queryKey of [softwareKey, sentinelKey])
      client
        .getQueryCache()
        .build(client, { queryKey })
        .setState({ status: 'error', error: new Error('Private source diagnostic') });

  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AppContextProvider>
        <WindowVisibilityContext.Provider value={visible}>
          <About secureConnection={secureConnection} localConnection={localConnection} />
        </WindowVisibilityContext.Provider>
      </AppContextProvider>
    </QueryClientProvider>,
  );
  client.clear();
  return markup;
}

test('About reports installed Sentinel, OS and Docker alongside the Orbis version and Runtipi base', () => {
  const markup = render({ software: installed, status: sentinel });
  expect(markup).toContain('<h3 id="about-software-title">Installed software</h3>');
  expect(markup).toContain('<dt>Orbis</dt><dd>0.1.2</dd>');
  expect(markup).toContain('<dt>Runtipi base</dt><dd>4.10.1</dd>');
  expect(markup).toContain('<dt>Sentinel</dt><dd>0.8.5</dd>');
  expect(markup).not.toContain('0.9.0');
  expect(markup).toContain('<dt>Operating system</dt><dd>Ubuntu 24.04.4 LTS</dd>');
  expect(markup).toContain('<dt>Docker</dt><dd>29.2.1</dd>');
});

test('About keeps the build number and omits technical release identifiers', () => {
  const status = { consoleReady: true, signatureRequiredFrom: 'v0.9.14-beta.1' };
  const markup = render({ ...status, operator: true });
  expect(markup).toContain('<dt>Build</dt><dd>261212b</dd>');
  expect(markup).not.toContain('<dt>Commit</dt>');
  expect(markup).not.toContain('<dt>Image digest</dt>');
  expect(markup).not.toContain('<dt>Publisher signatures</dt>');
  expect(render(status)).not.toContain('Publisher signatures');
  expect(render({ ...status, operator: true, signatureRequiredFrom: '/private/diagnostic' })).not.toContain('Publisher signatures');
});

test('About offers approved Tailscale and the standalone recovery page on LAN', () => {
  const url = 'https://recovery.example.ts.net:9443/sentinel/recovery/';
  const secondary = { state: 'available-on-tailnet', url } as const;
  const access = {
    state: 'configured',
    portalUrl: 'https://localhost:9443/sentinel/recovery/',
    unitState: 'active',
    enrollment: 'activated',
  } as const;
  const markup = render({ operator: true, secureConnection: false, localConnection: false, access, secondary });
  expect(markup).toContain(`href="${url}"`);
  expect(markup).toContain('>Open Tailscale recovery</a>');
  expect(markup).toContain('href="/recovery/"');
  expect(markup).not.toContain('>Open Sentinel</button>');
  expect(render({ access, secondary })).not.toContain(url);
});

test('unavailable Tailscale recovery leaves the standalone recovery page usable without server instructions', () => {
  for (const state of ['local-only', 'disconnected', 'companion-changed', 'device-key-expired', 'relay-inactive', 'check-recovery-setup'] as const) {
    const markup = render({ operator: true, secondary: { state, url: null } });
    expect(markup).not.toContain('Tailscale recovery');
    expect(markup).toContain('href="/recovery/"');
  }
});

const portalUrl = 'https://independent.example:8443/sentinel/recovery/';

test('opens the standalone recovery page during storage review without a broken recovery link', () => {
  const markup = render({ operator: true, access: { state: 'storage-review', portalUrl: null, unitState: null } });
  expect(markup).not.toContain('folder permissions');
  expect(markup).toContain('href="/recovery/"');
});

test('distinguishes the prepared local HTTPS route from recovery sign-in', () => {
  const markup = render({ operator: true, access: { state: 'prepared', portalUrl: 'https://localhost:9443/sentinel/recovery/', unitState: null } });
  expect(markup).not.toContain('Finish recovery setup on the server');
  expect(markup).not.toContain('over SSH');
  expect(markup).toContain('href="/recovery/"');
  expect(markup).not.toContain('Pause Orbis');
});

test('shows the standalone recovery page on LAN and the link in a local session', () => {
  const url = 'https://localhost:9443/sentinel/recovery/';
  const access = { state: 'configured', portalUrl: url, unitState: 'active', enrollment: 'activated' } as const;
  const lan = render({ operator: true, access });
  expect(lan).toContain('href="/recovery/"');
  expect(lan).not.toContain('ssh -N');
  expect(lan).not.toContain(`href="${url}"`);
  expect(lan).not.toContain('Pause Orbis');
  const local = render({ operator: true, access, localConnection: true });
  expect(local).toContain(`href="${url}"`);
  expect(local).toContain('Pause Orbis');
});

test('a local listener awaiting enrollment needs no console command for browser access', () => {
  const access = {
    state: 'configured',
    portalUrl: 'https://localhost:9443/sentinel/recovery/',
    unitState: 'active',
    enrollment: 'not-started',
  } as const;
  const operator = render({ operator: true, access, consoleReady: true });
  expect(operator).not.toContain('orbis recovery enroll');
  expect(operator).toContain('href="/recovery/"');
  expect(render({ operator: true, access })).not.toContain('orbis recovery enroll');
  expect(render({ operator: true, access: { ...access, portalUrl }, consoleReady: true })).not.toContain('orbis recovery enroll');
  expect(render({ access, consoleReady: true })).not.toContain('orbis recovery enroll');
});

test('the dedicated Tailscale portal uses its approved TLS name without SSH instructions', () => {
  const portalUrl = 'https://recovery.example.ts.net:5443/sentinel/recovery/';
  const markup = render({ operator: true, access: { state: 'configured', portalUrl, unitState: 'active', enrollment: 'activated' } });
  expect(markup).toContain(portalUrl);
  expect(markup).not.toContain('ssh -N');
  const legacy = render({
    operator: true,
    access: { state: 'configured', portalUrl: 'https://sentinel.example:8443/sentinel/recovery/', unitState: 'active' },
  });
  expect(legacy).not.toContain('over SSH');
});
test('shows the staged operator the next human step without claiming emergency key confirmation', () => {
  const access = { state: 'configured', portalUrl, unitState: 'active', enrollment: 'key-prepared' } as const;
  const operator = render({ operator: true, access });
  expect(operator).toContain('Save your emergency key offline');
  expect(operator).toContain('confirm the saved file');
  expect(operator).toContain('href="/recovery/"');
  expect(operator).not.toContain('Host recorded a key acknowledgment.');
  expect(render({ access })).not.toContain('Save your emergency key offline');
});

test('only operators see recovery and only an active, enrolled portal gets a link', () => {
  const access = { state: 'configured', portalUrl, unitState: 'active', enrollment: 'activated' } as const;
  const member = render({ access, consoleReady: true, secondary: { state: 'available-on-tailnet', url: portalUrl } });
  expect(member).not.toContain('setting-sentinel-recovery');
  expect(member).not.toContain(portalUrl);
  expect(member).not.toContain('Console instructions');
  const markup = render({ operator: true, access });
  const reset = markup.indexOf('>Reset options</h3>');
  expect(member).not.toContain('setting-system-reset');
  expect(markup).toContain('Reset accounts and settings, or erase apps and their data too.');
  const resetButton = markup.match(/<button [^>]*data-setting-review="reset-orbis"[^>]*>/)?.[0];
  expect(resetButton).toContain('aria-label="Review reset options"');
  expect(resetButton).not.toContain('title=');
  expect(resetButton).toContain('aria-haspopup="dialog"');
  expect(resetButton).toContain('btn-danger');
  expect(resetButton).toContain('btn-icon');
  expect(reset).toBeGreaterThan(0);
  expect(markup.indexOf('>Recovery</h3>')).toBeGreaterThan(reset);
  expect(markup).toContain(`href="${portalUrl}" target="_blank" rel="noopener noreferrer"`);
  const recoveryLink = markup.match(/<a [^>]*href="\/recovery\/"[^>]*>/)?.[0];
  expect(recoveryLink).toContain('aria-label="Open Sentinel"');
  expect(recoveryLink).not.toContain('title=');
  expect(recoveryLink).toContain('btn-primary');
  expect(recoveryLink).toContain('btn-icon');
  expect(recoveryLink).not.toContain('target=');
  expect(markup).not.toContain('>Open Sentinel</a>');
  for (const unitState of ['active', 'inactive', 'unknown'] as const) {
    const unverified = render({ operator: true, access: { state: 'configured', portalUrl, unitState } });
    expect(unverified).toContain('href="/recovery/"');
    expect(unverified).not.toContain(portalUrl);
    expect(unverified).not.toContain('Pause Orbis');
  }
});

test('healthy Sentinel and stale access after authentication failure cannot fabricate recovery access', () => {
  const missing = render({ operator: true, status: sentinel, access: { state: 'missing', portalUrl: null, unitState: null } });
  expect(missing).not.toContain('Console instructions');
  expect(missing).toContain('href="/recovery/"');
  const stale = render({
    status: sentinel,
    operator: true,
    access: { state: 'configured', portalUrl, unitState: 'active', enrollment: 'activated' },
    accessError: new SentinelStatusError(401),
  });
  expect(stale).toContain('Sign in again to check recovery access.');
  expect(stale).not.toContain(portalUrl);
  expect(stale).not.toContain('Open Sentinel');
  expect(stale).not.toContain('Recovery service active.');
  expect(stale).not.toContain('Pause Orbis');
  const unknownEnrollment = render({ operator: true, access: { state: 'configured', portalUrl, unitState: 'active' } });
  expect(unknownEnrollment).toContain('href="/recovery/"');
  expect(unknownEnrollment).not.toContain('Pause Orbis');
  const unavailable = render({ operator: true, status: sentinel, access: { state: 'unavailable', portalUrl: null, unitState: null } });
  expect(unavailable).not.toContain('>Open Sentinel</button>');
  expect(unavailable).toContain('href="/recovery/"');
});

test('recovery entry is offered only to an active, activated operator and cannot run from a hidden section', () => {
  const access = { state: 'configured', portalUrl, unitState: 'active', enrollment: 'activated' } as const;
  const operator = render({ operator: true, access });
  expect(operator).not.toContain('test sign-in while Orbis is still available');
  expect(operator).toMatch(
    /<button[^>]*aria-disabled="false"[^>]*><svg[\s\S]*?<\/svg><span class="orbis-control-label">Pause Orbis<\/span><\/button>/,
  );
  expect(render({ access })).not.toContain('Pause Orbis');
  expect(render({ operator: true, access: { ...access, unitState: 'inactive' } })).not.toContain('Pause Orbis');
  expect(render({ operator: true, access: { ...access, enrollment: 'operator-staged' } })).not.toContain('Pause Orbis');
  expect(render({ operator: true, access, visible: false })).toMatch(
    /<button[^>]*\sdisabled=""[^>]*><svg[\s\S]*?<\/svg><span class="orbis-control-label">Pause Orbis<\/span><\/button>/,
  );
});

test('an operator on HTTP can open Sentinel in the same tab and sees how to sign in to Orbis over HTTPS', () => {
  const access = { state: 'configured', portalUrl, unitState: 'active', enrollment: 'activated' } as const;
  const browser = render({ operator: true, access, secureConnection: false });
  expect(browser).toContain('Open Sentinel');
  expect(browser).toContain('Sign in to Orbis over HTTPS to pause Orbis for recovery.');
  expect(browser).toContain('secure_setup=1');
  expect(browser).not.toContain('Pause Orbis');
  const prepared = render({ operator: true, access: { ...access, enrollment: 'key-prepared' }, secureConnection: false });
  expect(prepared).toContain('Sign in over HTTPS to finish portal setup.');
  expect(render({ access, secureConnection: false })).not.toContain('Set up HTTPS');
});

test('operators can recover on the host without enrolling a browser or configuring HTTPS', () => {
  const access = { state: 'missing', portalUrl: null, unitState: null } as const;
  const markup = render({ operator: true, access, consoleReady: true, secureConnection: false });
  expect(markup).toContain('id="setting-sentinel-recovery"');
  expect(markup).not.toContain('over SSH');
  expect(markup).toContain('href="/recovery/"');
  expect(markup).not.toContain('Recovery is ready on this host.');
  expect(markup).not.toContain('Console instructions');
  expect(markup).not.toContain('Set up HTTPS');
  expect(render({ access, consoleReady: true })).not.toContain('Console instructions');
});

test('missing portal guides the operator without offering to start recovery', () => {
  const access = { state: 'missing', portalUrl: null, unitState: null } as const;
  const guidance = 'Open Sentinel to repair or restore Orbis.';
  const markup = render({ operator: true, access });
  expect(markup).toContain(guidance);
  expect(markup).not.toContain('Pause Orbis');
  expect(render({ access })).not.toContain(guidance);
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
  const access = {
    state: 'configured',
    portalUrl: 'https://localhost:9443/sentinel/recovery/',
    unitState: 'active',
    enrollment: 'activated',
  } as const;
  const markup = render({ operator: true, access, telemetry: { available: false } });
  expect(markup).toContain('<dt>CPU</dt><dd>Not reported</dd>');
  expect(markup).toContain('<dt>Memory</dt><dd>Not reported</dd>');
  expect(markup).toContain('href="/recovery/"');
});

test('About links to Sentinel and leaves recovery key management inside the console', () => {
  const access = { state: 'storage-review', portalUrl: null, unitState: null } as const;
  for (const secureConnection of [true, false]) {
    const markup = render({ operator: true, access, secureConnection });
    expect(markup).toContain('aria-label="Open Sentinel"');
    expect(markup).not.toContain('Offline update recovery');
    expect(markup).not.toContain('Save recovery key');
    expect(markup).not.toContain('sentinel-activation');
  }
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
