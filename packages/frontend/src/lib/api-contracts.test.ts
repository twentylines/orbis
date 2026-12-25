import { afterEach, expect, spyOn, test } from 'bun:test';
import { nearbyInterfaces, scanNearby } from '@/components/nearby-servers/nearby-api';
import { readAccountSecurity } from '@/desktop/account-security-api';
import { readAutomaticUpdateSettings, saveAppUpdateSchedule } from '@/desktop/automatic-updates-api';
import { hostRequest } from '@/desktop/core-update-api';
import { passkeyListOptions, updatePasskeyPolicy } from '@/modules/auth/passkeys/passkey-api';
import { cancelRestoreRequest, readRestoreRequests } from '@/modules/host-transfer/receiver-request-api';
import { readClusterSync, saveReceiving } from '@/modules/settings/containers/cluster-sync-api';
import { backupRequest } from '@/modules/system-backups/backup-api';
import { settingsBundleDownloadInfo, settingsBundleRequest } from '@/modules/system-backups/settings-bundle-api';
import { resetPasskeyOptions } from '@/modules/system-reset/reset-api';
import { frameworkCustomisationRequest } from '@/modules/theme-packs/framework-customisation-api';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const { signal } = new AbortController();
const theme = { id: 'demo-theme', version: '1.0.0' } as Parameters<typeof frameworkCustomisationRequest>[0];
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function exchange(send: () => Promise<unknown>, answer: () => Response) {
  const timeout = spyOn(AbortSignal, 'timeout');
  let request = '';
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const strict = init.cache === 'no-store' && init.redirect === 'error' ? 'strict' : 'plain';
    request = `${init.method} ${url} ${init.body ?? '-'} ${timeout.mock.calls.flat().join() || 'no limit'} ${strict} ${init.credentials}`;
    return answer();
  }) as typeof fetch;
  const outcome = await send().then(
    () => 'accepted',
    (error: Error) => error.message,
  );
  timeout.mockRestore();
  return { request, outcome };
}

const requests: [send: () => Promise<unknown>, request: string][] = [
  [() => nearbyInterfaces(signal), 'GET /api/nearby-discovery/interfaces - no limit strict'],
  [() => scanNearby('eth0'), 'POST /api/nearby-discovery/scan {"interface":"eth0"} no limit strict'],
  [() => readAccountSecurity(signal), 'GET /api/account-security - 20000 strict'],
  [() => readAutomaticUpdateSettings(signal), 'GET /api/host-updates/automatic - 20000 plain'],
  [() => saveAppUpdateSchedule('a:b', { mode: 'global' }), 'PUT /api/host-updates/automatic/apps/a%3Ab {"mode":"global"} 20000 plain'],
  [() => hostRequest('packages'), 'GET /api/host-updates/packages - 210000 plain'],
  [() => hostRequest('packages/plan', { fullUpgrade: true }), 'POST /api/host-updates/packages/plan {"fullUpgrade":true} 310000 plain'],
  [() => hostRequest('apply', { planId: id }, signal), `POST /api/host-updates/apply {"planId":"${id}"} 135000 plain`],
  [() => passkeyListOptions().queryFn(), 'GET /api/auth/passkeys - 20000 plain'],
  [
    () => updatePasskeyPolicy({ requireTotpAfterPasskey: true, password: 'p' }),
    'PUT /api/auth/passkeys/policy {"requireTotpAfterPasskey":true,"password":"p"} 20000 plain',
  ],
  [() => readRestoreRequests(signal), 'GET /api/system-backups/transfers/requests - 30000 strict'],
  [() => cancelRestoreRequest(id), `POST /api/system-backups/transfers/requests/outgoing/${id}/cancel {} 30000 strict`],
  [() => readClusterSync(signal), 'GET /api/cluster/settings-sync - no limit strict'],
  [() => saveReceiving(1, []), 'PUT /api/cluster/settings-sync/receiving {"revision":1,"categories":[]} no limit strict'],
  [() => backupRequest(`/imports/${id}`, 'DELETE'), `DELETE /api/system-backups/imports/${id} - no limit strict`],
  [() => settingsBundleRequest('/imports', 'POST', {}), 'POST /api/system-backups/settings-bundles/imports {} 30000 strict'],
  [() => resetPasskeyOptions('keep', signal), 'POST /api/system-reset/passkey-options {"accounts":"keep"} 40000 strict'],
  [() => frameworkCustomisationRequest(theme, signal), 'GET /api/theme-framework/installed/demo-theme/1.0.0/settings - 15000 strict'],
];
test.each(requests)('request %#', async (send, expected) => {
  expect((await exchange(send, () => Response.json({}))).request).toBe(`${expected} same-origin`);
});

const refusals: [name: string, send: () => Promise<unknown>, messages: Record<string, number[]>][] = [
  [
    'restore request',
    () => readRestoreRequests(),
    {
      'Check the source address, password, authentication code and certificate confirmation.': [400],
      'Sign in again to continue this restore request.': [401],
      'This action requires an operator session and a verified private HTTPS source.': [403],
      'This restore request is unavailable or expired. Start a new request.': [404],
      'Check active transfers, backup recovery and source approval, then refresh status.': [409],
      'Too many attempts. Wait a minute before trying again.': [429],
      'The source could not be reached. Check its private HTTPS address, certificate trust and Orbis version.': [500, 503],
    },
  ],
  [
    'settings sync',
    () => readClusterSync(),
    {
      'Sign in again to manage settings sync.': [401],
      'Use an operator session on the correct primary or receiving server.': [403],
      'Settings sync is unavailable on this paired server. Update both servers before trying again.': [404],
      'Settings or receiving choices changed. Refresh, review this host and save or sync again.': [409],
      'Too many requests. Wait a minute before retrying.': [429],
      'Settings sync did not finish. Refresh status and check the paired server connection.': [400, 500, 503],
    },
  ],
  [
    'backup',
    () => backupRequest(''),
    {
      'Check your password, authentication code, backup passphrase and selected file, then try again.': [400],
      'Sign in again to continue. Backup status will be checked after sign-in.': [401],
      'This action needs an operator session and a valid authentication code, if enabled.': [403],
      'Full backup support or this saved backup is unavailable on this server.': [404],
      'The server could not safely continue. Refresh status and resolve active tasks, compatibility or recovery before retrying.': [409],
      'Too many attempts. Wait a minute before trying again.': [429],
      'The backup request did not finish. Check the connection and refresh status before retrying.': [500, 503],
    },
  ],
  [
    'reset',
    () => resetPasskeyOptions('keep', signal),
    {
      'Reset was not confirmed. Check your password and authentication code, then try again.': [400],
      'Sign in with an operator account before resetting Orbis.': [401, 403],
      'Server state changed or needs recovery. Check its status before retrying.': [409],
      'Wait a minute before trying again.': [429],
      'Reset could not start because the server reported an error. Check server status before retrying.': [404, 500, 503],
    },
  ],
  [
    'theme settings',
    () => frameworkCustomisationRequest(theme, signal),
    {
      'Sign in again to customise themes.': [401],
      'Theme customisation requires an operator account.': [403],
      'This theme version is unavailable. Refresh the Store and try again.': [404],
      'These settings changed. Reload the saved settings before saving.': [409],
      'The theme settings could not be loaded.': [400, 429, 500, 503],
    },
  ],
];
test.each(refusals)('%s refusals', async (_name, send, messages) => {
  for (const [message, statuses] of Object.entries(messages))
    for (const status of statuses) expect((await exchange(send, () => new Response('<html>', { status }))).outcome).toBe(message);
});

test('update schedules and clocks are read strictly', async () => {
  const outcome = async (fields: object) =>
    (
      await exchange(
        () => readAutomaticUpdateSettings(),
        () => Response.json(fields),
      )
    ).outcome;
  const clock = 'The server time could not be read safely. Try again.';
  const schedule = 'The independent update schedule could not be read safely.';
  const independent = (orbisSchedule: unknown, revision: unknown = 0) => ({ capabilities: ['independent-schedules.v1'], revision, orbisSchedule });
  expect(await outcome({ serverTime: { now: 8.64e15, timezone: 'UTC' } })).toBe('accepted');
  for (const serverTime of [null, { now: 1 }, { now: 1.5, timezone: 'UTC' }, { now: 8.64e15 + 1, timezone: 'UTC' }, { now: 1, timezone: 'No/No' }])
    expect(await outcome({ serverTime })).toBe(clock);
  expect(await outcome({ serverTime: { now: 1, timezone: 'UTC', extra: 1 } })).toBe(clock);
  expect(await outcome(independent({ time: '23:59', timezone: 'UTC' }))).toBe('accepted');
  for (const value of [undefined, null, { time: '24:00', timezone: 'UTC' }, { time: '04:00' }, { time: '04:00', timezone: 'UTC', extra: 1 }])
    expect(await outcome(independent(value))).toBe(schedule);
  expect(await outcome(independent({ time: '04:00', timezone: 'UTC' }, 2 ** 53))).toBe(schedule);
  for (const capabilities of [null, [1], ['x'.repeat(81)], Array(17).fill('x')])
    expect(await outcome({ capabilities })).toBe('Update schedule capabilities could not be read safely.');
});

test('download information belongs to the requested backup', async () => {
  const info = {
    version: 1,
    href: `/api/system-backups/settings-bundles/${id}/download`,
    filename: `orbis-settings-${id}.orbis-settings`,
    bytes: 5,
    sha256: 'a'.repeat(64),
  };
  const outcome = async (fields: object) =>
    (
      await exchange(
        () => settingsBundleDownloadInfo(id),
        () => Response.json({ ...info, ...fields }),
      )
    ).outcome;
  expect(await outcome({})).toBe('accepted');
  for (const wrong of [{ version: 2 }, { href: '/x' }, { filename: 'x' }, { bytes: 0 }, { bytes: 2 ** 53 }, { sha256: 'x' }, { extra: 1 }])
    expect(await outcome(wrong)).toBe('Download information could not be verified.');
});
