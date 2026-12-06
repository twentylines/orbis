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
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(appContextQueryKey(), { user: { id: 7, operator }, version: { current: '4.10.1' } });
  client.setQueryData(installedOrbisBuildOptions().queryKey, {
    version: 'v0.1.2',
    commit: null,
    imageDigest: null,
    runtipiCompatibility: '4.10.1',
  });
  const sentinelKey = sentinelStatusOptions(true).queryKey;
  const softwareKey = ['orbis-installed-software'];
  if (status) client.setQueryData(sentinelKey, status);
  if (software) client.setQueryData(softwareKey, software);
  if (telemetry) client.setQueryData([...telemetryQueryKey, '/api/system/telemetry'], telemetry);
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

test('About reports installed Sentinel, OS and Docker alongside the Orbis version and compatibility base', () => {
  const markup = render({ software: installed, status: sentinel });
  expect(markup).toContain('<h3 id="about-software-title">Installed software</h3>');
  expect(markup).toContain('<dt>Orbis</dt><dd>0.1.2</dd>');
  expect(markup).toContain('<dt>Compatibility base</dt><dd>4.10.1</dd>');
  expect(markup).toContain('<dt>Sentinel</dt><dd>0.8.5</dd>');
  expect(markup).not.toContain('0.9.0');
  expect(markup).toContain('<dt>Operating system</dt><dd>Ubuntu 24.04.4 LTS</dd>');
  expect(markup).toContain('<dt>Docker</dt><dd>29.2.1</dd>');
});

test('About offers only the remote recovery link on authorized LAN, separately from local SSH instructions', () => {
  const url = 'https://recovery.example.ts.net:9443/sentinel/recovery/';
  const secondary = { state: 'available-on-tailnet', url } as const;
  const access = { state: 'configured', portalUrl: 'https://localhost:9443/sentinel/recovery/', unitState: 'active' } as const;
  const markup = render({ operator: true, secureConnection: false, localConnection: false, access, secondary });
  expect(markup).toContain(`href="${url}"`);
  expect(markup).toContain('>Open Tailscale recovery</a>');
  expect(markup).toContain('Recover from the console or over SSH');
  expect(markup).not.toContain('>Open Sentinel</a>');
  expect(render({ access, secondary })).not.toContain(url);
});

test('About omits the unconfigured Tailscale action and gives the operator specific recovery guidance', () => {
  expect(render({ operator: true, secondary: { state: 'local-only', url: null } })).not.toContain('Tailscale recovery');
  for (const [state, guidance] of [
    ['disconnected', 'Reconnect it to Tailscale'],
    ['companion-changed', 'Review the approved Tailscale companion'],
    ['device-key-expired', 'Reauthenticate the companion'],
    ['relay-inactive', 'Check the recovery relay'],
    ['check-recovery-setup', 'Check the recovery setup'],
  ] as const) {
    const markup = render({ operator: true, secondary: { state, url: null } });
    expect(markup).toContain(guidance);
    expect(markup).not.toContain('Open Tailscale recovery');
  }
});

const portalUrl = 'https://independent.example:8443/sentinel/recovery/';

test('distinguishes the prepared local HTTPS route from recovery sign-in', () => {
  const markup = render({ operator: true, access: { state: 'prepared', portalUrl: 'https://localhost:9443/sentinel/recovery/', unitState: null } });
  expect(markup).toContain('Recovery setup required.');
  expect(markup).toContain('Set up your emergency key on the machine running Orbis');
  expect(markup).not.toContain('Recover from the console or over SSH');
  expect(markup).not.toContain('Open Sentinel');
  expect(markup).not.toContain('Pause Orbis');
});

test('shows safe localhost recovery guidance on LAN and the link in a local session', () => {
  const url = 'https://localhost:9443/sentinel/recovery/';
  const access = { state: 'configured', portalUrl: url, unitState: 'active', enrollment: 'activated' } as const;
  const lan = render({ operator: true, access });
  expect(lan.replaceAll('<wbr/>', '')).toContain(url);
  expect(lan.replaceAll('<wbr/>', '')).toContain('ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:9443:127.0.0.1:9443 USER@ORBIS_LAN_ADDRESS');
  expect(lan).toContain('Trust the installation’s recovery certificate authority');
  expect(lan).not.toContain(`href="${url}"`);
  expect(lan).not.toContain('Pause Orbis');
  const local = render({ operator: true, access, localConnection: true });
  expect(local).toContain(`href="${url}"`);
  expect(local).toContain('Pause Orbis');
});

test('the dedicated Tailscale portal keeps its TLS name and the approved loopback port for SSH fallback', () => {
  const portalUrl = 'https://recovery.example.ts.net:5443/sentinel/recovery/';
  const markup = render({ operator: true, access: { state: 'configured', portalUrl, unitState: 'active' } });
  expect(markup).toContain(portalUrl);
  expect(markup.replaceAll('<wbr/>', '')).toContain('ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:5443:127.0.0.2:5443 USER@ORBIS_LAN_ADDRESS');
  expect(markup).toContain('map <code>recovery.example.ts.net</code> to <code>127.0.0.1</code>');
  const legacy = render({
    operator: true,
    access: { state: 'configured', portalUrl: 'https://sentinel.example:8443/sentinel/recovery/', unitState: 'active' },
  });
  expect(legacy).not.toContain('Recover from the console or over SSH');
});
test('shows the staged operator the next human step without claiming emergency key confirmation', () => {
  const access = { state: 'configured', portalUrl, unitState: 'active', enrollment: 'key-prepared' } as const;
  const operator = render({ operator: true, access });
  expect(operator).toContain('Emergency key prepared.');
  expect(operator).toContain('confirm the saved file');
  expect(operator).not.toContain('Open Sentinel');
  expect(operator).not.toContain('Host recorded a key acknowledgment.');
  expect(render({ access })).not.toContain('Emergency key prepared.');
});

test('places recovery below Reset Orbis and links directly to the independent portal', () => {
  for (const unitState of ['active', 'inactive', 'unknown'] as const) {
    const markup = render({ operator: true, access: { state: 'configured', portalUrl, unitState } });
    const reset = markup.indexOf('>Reset Orbis</h3>');
    expect(reset).toBeGreaterThan(0);
    expect(markup.indexOf('>Recovery</h3>')).toBeGreaterThan(reset);
    expect(markup).toMatch(
      /<a[^>]*href="https:\/\/independent\.example:8443\/sentinel\/recovery\/"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>Open Sentinel<\/a>/,
    );
    expect(markup).toContain(unitState === 'unknown' ? 'Recovery service status unknown.' : `Recovery service ${unitState}.`);
    expect(markup).toContain('Open the portal to check sign-in availability.');
    expect(markup).not.toContain('Pause Orbis');
  }
});

test('healthy Sentinel and stale access after authentication failure cannot fabricate recovery access', () => {
  const missing = render({ status: sentinel, access: { state: 'missing', portalUrl: null, unitState: null } });
  expect(missing).toContain('Recovery setup is pending.');
  expect(missing).not.toContain('Open Sentinel');
  const stale = render({
    status: sentinel,
    operator: true,
    access: { state: 'configured', portalUrl, unitState: 'active', enrollment: 'activated' },
    accessError: new SentinelStatusError(401),
  });
  expect(stale).toContain('Sign in again to check recovery access.');
  expect(stale).not.toContain(portalUrl);
  expect(stale).not.toContain('Recovery service active.');
  expect(stale).not.toContain('Pause Orbis');
  const unknownEnrollment = render({ operator: true, access: { state: 'configured', portalUrl, unitState: 'active' } });
  expect(unknownEnrollment).toContain('Enrollment progress could not be verified.');
  expect(unknownEnrollment).not.toContain('Pause Orbis');
  const unavailable = render({ status: sentinel, access: { state: 'unavailable', portalUrl: null, unitState: null } });
  expect(unavailable).toContain('Recovery access could not be verified.');
  expect(unavailable).not.toContain('Open Sentinel');
});

test('recovery entry is offered only to an active, activated operator and cannot run from a hidden section', () => {
  const access = { state: 'configured', portalUrl, unitState: 'active', enrollment: 'activated' } as const;
  const operator = render({ operator: true, access });
  expect(operator).not.toContain('test sign-in while Orbis is still available');
  expect(operator).toMatch(/<button[^>]*aria-disabled="false"[^>]*><svg[\s\S]*?<\/svg>Pause Orbis<\/button>/);
  expect(render({ access })).not.toContain('Pause Orbis');
  expect(render({ operator: true, access: { ...access, unitState: 'inactive' } })).not.toContain('Pause Orbis');
  expect(render({ operator: true, access: { ...access, enrollment: 'operator-staged' } })).not.toContain('Pause Orbis');
  expect(render({ operator: true, access, visible: false })).toMatch(/<button[^>]*\sdisabled=""[^>]*><svg[\s\S]*?<\/svg>Pause Orbis<\/button>/);
});

test('an operator on HTTP can open Sentinel separately and sees how to sign in to Orbis over HTTPS', () => {
  const access = { state: 'configured', portalUrl, unitState: 'active', enrollment: 'activated' } as const;
  const browser = render({ operator: true, access, secureConnection: false });
  expect(browser).toContain('Open Sentinel');
  expect(browser).toContain('Sign in to Orbis over HTTPS to pause Orbis for recovery.');
  expect(browser).toContain('secure_setup=1');
  expect(browser).not.toContain('Pause Orbis');
  const prepared = render({ operator: true, access: { ...access, enrollment: 'key-prepared' }, secureConnection: false });
  expect(prepared).toContain('Sign in to Orbis over HTTPS to save and confirm the emergency key.');
  expect(render({ access, secureConnection: false })).not.toContain('Set up HTTPS');
});

test('missing portal guides the operator without offering to start recovery', () => {
  const access = { state: 'missing', portalUrl: null, unitState: null } as const;
  const guidance = 'Check the local recovery review in the installer output';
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
  const access = { state: 'configured', portalUrl: 'https://localhost:9443/sentinel/recovery/', unitState: 'active' } as const;
  const markup = render({ access, telemetry: { available: false } });
  expect(markup).toContain('<dt>CPU</dt><dd>Not reported</dd>');
  expect(markup).toContain('<dt>Memory</dt><dd>Not reported</dd>');
  expect(markup).toContain('Recover from the console or over SSH');
});
