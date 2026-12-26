import { it, expect } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { AssistantAction, AssistantMessage } from '@runtipi/common/schemas/assistant';
import { FirstSetup, setupTarget } from '../assistant-setup';
import { isRead } from '../assistant-apps';
import { jellyfinClient, Secrets } from '../assistant-secrets';

const app = 'music:store';
const target = { app, id: 42, createdAt: 35 };
const message = fromPartial<AssistantMessage>({ id: 'answer' });
const card = fromPartial<AssistantAction>({
  state: 'done',
  approval: { tool: 'install_app', target: { id: app }, changes: [{ label: 'Setup', setup: true }] },
});
const plan = { effects: [], targets: [target], mainPort: 3000 };
const secrets = new Secrets();
const peer = { id: 'other', pairing: 'server1', access: 'ask' as const, requiresConfirmation: false };
const check = (tool: string, input: Record<string, unknown> = {}, next = target) =>
  setupTarget({ tool, input: { app, ...input }, plan: { ...plan, targets: [next] }, era: 'a' });

it('keeps the original approval through automatic continuation and corrected calls, only on the same installation and paired server', () => {
  const setup = new FirstSetup();
  const suggestion = { tool: 'install_app', input: { app }, plan: { targets: [], effects: [] }, era: 'a', remote: peer };
  setup.record(message, card, suggestion, target);
  const approved = (next = target, remote = peer, answer = message, era = 'a') =>
    setup.includes(answer, { ...suggestion, remote, era, tool: 'control_app', input: { app, action: 'restart' } }, next, secrets);
  expect(approved()).toBe(true);
  expect(setup.includes(message, { ...suggestion, tool: 'uninstall_app' }, target, secrets)).toBe(false);
  expect(setup.includes(message, { ...suggestion, tool: 'control_app', input: { app, action: 'restart' } }, undefined, secrets)).toBe(false);
  expect(approved(target, { ...peer, requiresConfirmation: true })).toBe(false);
  expect(approved(target, { ...peer, id: 'different' })).toBe(false);
  const steered = { ...message };
  setup.record(steered, card, suggestion, target);
  expect(approved(target, peer, steered)).toBe(true);
  Object.assign(steered, { id: 'steered', parts: [] });
  expect(approved(target, peer, steered)).toBe(false);
  expect(approved({ ...target, id: 43 })).toBe(false);
  expect(approved({ ...target, createdAt: 36 })).toBe(false);
  expect(approved(target, { ...peer, pairing: 'server2' })).toBe(false);
  expect(approved(target, peer, { ...message, id: 'later' })).toBe(false);
  expect(approved(target, peer, message, 'b')).toBe(false);
  const local = { ...suggestion, tool: 'control_app', input: { app, action: 'restart' }, remote: undefined };
  expect(setup.includes(message, local, target, secrets)).toBe(false);
  for (const action of [
    { ...card, state: 'failed' as const },
    { ...card, isAutomatic: true },
    fromPartial<AssistantAction>({ ...card, approval: { ...card.approval, changes: [{ label: 'Setup' }] } }),
  ]) {
    const other = new FirstSetup();
    other.record(message, action, suggestion, target);
    expect(other.includes(message, { ...local, remote: peer }, target, secrets)).toBe(false);
  }
});
it('covers only first setup with private values made or entered for this answer, app and server', () => {
  const setup = new FirstSetup();
  const install = { tool: 'install_app', input: { app }, plan: { targets: [], effects: [] }, era: 'a' };
  setup.record(message, card, install, target);
  const apply = (password: string) =>
    setup.includes(message, { ...install, tool: 'app_request', input: { app, path: '/configure', json: { password } } }, target, secrets);
  expect(apply(secrets.generate('made', app, message.id))).toBe(true);
  expect(apply(secrets.put('entered', 'entered-value', app, false, false, undefined, message.id))).toBe(true);
  expect(apply(secrets.setting('captured', 'stored-value', app))).toBe(false);
  expect(apply(secrets.generate('old', app, 'other'))).toBe(false);
  expect(apply(secrets.generate('peer', app, 'answer:peer'))).toBe(false);
  expect(apply(secrets.generate('other', 'other:store', message.id))).toBe(false);
});
it('excludes destructive operations, privileged commands, new addresses, paths outside app data and changes to other apps', () => {
  for (const [name, input] of [
    ['app_request', { method: 'DELETE' }],
    ['app_request', { path: '/factory%2Dreset' }],
    ['app_request', { path: '/configure', json: { domain: 'example.test' } }],
    ['reset_app', {}],
    ['uninstall_app', {}],
    ['run_on_server', {}],
    ['run_in_app', { user: 'root', command: 'id' }],
    ['run_in_app', { user: '1000', command: 'rm file' }],
    ['write_app_file', { path: '../other/settings' }],
    ['control_app', { action: 'delete' }],
    ['change_app_settings', { settings: { NETWORK_INTERFACE: '0.0.0.0' } }],
    ['change_app_settings', { settings: { openPort: true } }],
    ['change_app_settings', { settings: { domain: 'example.test' } }],
    ['change_app_settings', { settings: { port: 3000 } }],
    ['change_app_settings', { settings: { ALLOW_SIGNUPS: true } }],
    ['change_app_settings', { settings: { REMOTE_ACCESS: true } }],
    ['change_app_settings', { settings: { LANG: 'en', SHARE: true } }],
    ['control_app', { action: 'start', app: 'other:store' }],
    ['app_request', { path: '/configure', method: 'POST' }],
    ['app_request', { path: '/setup', method: 'PUT' }],
    ['write_app_file', { path: 'data/settings' }],
    ['run_in_app', { user: '1000', command: 'id' }],
  ] as const)
    expect(check(name, input), name).toBeUndefined();
  for (const [tool, input] of [
    ['change_app_settings', { settings: { LANG: 'en' } }],
    ['control_app', { action: 'restart' }],
  ] as const)
    expect(check(tool, input)).toEqual(target);
});

it('covers the guide requests after private fields are cleaned, including every Jellyfin wizard step', () => {
  const password = '{{secret:admin}}';
  const headers = { Authorization: jellyfinClient };
  const remote = { EnableRemoteAccess: false, EnableAutomaticPortMapping: false };
  const config = { UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en' };
  const dns = { web: { ip: '0.0.0.0', port: 3000 }, dns: { ip: '0.0.0.0', port: 53 }, username: 'admin', password };
  for (const [name, path, body] of [
    ['jellyfin', '/Startup/Configuration', { headers, json: config }],
    ['jellyfin', '/Startup/User', { headers, json: { Name: 'admin', Password: password } }],
    ['jellyfin', '/Startup/RemoteAccess', { headers, json: remote }],
    ['jellyfin', '/Startup/Complete', { headers, json: {} }],
    ['adguard', '/control/install/configure', { json: dns, port: 3000 }],
    ['adguard', '/control/login', { json: { name: 'admin', password } }],
    ['pi-hole', '/api/auth', { json: { password } }],
    ['immich', '/api/auth/admin-sign-up', { json: { email: 'test@example.test', name: 'Admin', password } }],
    [
      'homeassistant-1',
      '/api/onboarding/users',
      { json: { client_id: 'https://home.test/', name: 'Admin', username: 'admin', language: 'en', password } },
    ],
    ['qbittorrent', '/api/v2/auth/login', { form: { username: 'admin', password } }],
    ['qbittorrent', '/api/v2/app/setPreferences', { form: { json: JSON.stringify({ web_ui_password: password }) } }],
  ] as const) {
    const app = name + ':store';
    const next = { ...target, app };
    const vault = new Secrets();
    expect(vault.generate('admin', app, message.id)).toBe(password);
    const input = { app, method: 'POST', path, ...body };
    expect(vault.clean(input, app)).toEqual(input);
    expect(vault.forSetup('app_request', input, message.id)).toBe(true);
    expect(check('app_request', input, next), path).toEqual(next);
  }
  expect(isRead('app_request', { app: 'adguard:store', path: '/control/install/get_addresses' })).toBe(true);
  expect(isRead('app_request', { app: 'nextcloud:store', path: '/status.php' })).toBe(true);
});

it('keeps the paired app session for verification without retaining imported passwords', () => {
  const session = new Secrets();
  const login = new Secrets(session);
  login.importValues([{ name: 'admin', value: 'private-value' }]);
  const installation = 'adguard:store/7/5';
  login.cookies(installation).set('sid', 'session-value');
  expect(session.cookies(installation).get('sid')).toBe('session-value');
  expect(session.cookies('adguard:store/8/6').size).toBe(0);
  expect(new Secrets().cookies(installation).size).toBe(0);
  expect(session.serialize()).not.toContain('private-value');
});

it('preserves the password as a single JSON value in qBittorrent preferences', () => {
  const vault = new Secrets();
  const app = 'qbittorrent:store';
  const value = 'a"b\\c';
  const password = vault.put('login', value, app, false, false, undefined, message.id);
  const input = { app, form: { json: JSON.stringify({ web_ui_password: password }) } };
  expect(vault.resolve('app_request', input).form).toEqual({ json: JSON.stringify({ web_ui_password: value }) });
});

it('asks for changes beyond the wizard, other ports and connections to other services', () => {
  for (const [name, path, body] of [
    ['jellyfin', '/Startup/RemoteAccess', { json: { EnableRemoteAccess: true, EnableAutomaticPortMapping: false } }],
    ['jellyfin', '/Startup/RemoteAccess', { json: { EnableRemoteAccess: false, EnableAutomaticPortMapping: true } }],
    ['jellyfin', '/Startup/Complete', { json: { extra: true } }],
    ['jellyfin', '/Startup/Complete', { json: {}, port: 8080 }],
    ['jellyfin', '/Startup/Complete', { json: {}, headers: { Authorization: '{{secret:old}}' } }],
    ['other', '/Startup/Complete', { json: {} }],
    ['qbittorrent', '/api/v2/app/setPreferences', { form: { json: JSON.stringify({ web_ui_password: '{{secret:admin}}', upnp: true }) } }],
    ['sonarr', '/api/v3/downloadclient', { json: { fields: [{ name: 'host', value: 'qbittorrent' }] } }],
    ['prowlarr', '/api/v1/applications', { json: { fields: [{ name: 'baseUrl', value: 'http://sonarr:8989' }] } }],
  ] as const) {
    const app = name + ':store';
    expect(check('app_request', { app, path, method: 'POST', ...body }, { ...target, app }), path).toBeUndefined();
  }
});

it.each([
  ['adguard:migrated', '/control/status'],
  ['AdGuard Home', '/control/install/get_addresses'],
  ['pi-hole', 'APP_PASSWORD'],
  ['Jellyfin', '/Startup/Complete'],
  ['immich', '/api/auth/admin-sign-up'],
  ['nextcloud', 'NEXTCLOUD_ADMIN_PASSWORD'],
  ['Vaultwarden', '/alive'],
  ['homeassistant-1:migrated', '/api/onboarding/users'],
])('returns the first-run instructions for %s', async (app, expected) => {
  const { setupGuide, dialog } = await import('../assistant-dialog');
  const guide = setupGuide(dialog('setup_guide', { app }).app);
  expect(guide).toContain(expected);
  expect(guide).not.toContain('/api/v3/downloadclient');
});
it('keeps temporary session and onboarding credentials out of results', () => {
  const output = JSON.stringify(new Secrets().clean({ session: { sid: 'private-session', csrf: 'private-csrf' }, auth_code: 'private-code' }, app));
  expect(output).not.toContain('private-');
});

it('keeps the install result pending until its own service has answered', async () => {
  const { taskResult } = await import('../assistant-jobs');
  const ready = Promise.withResolvers<boolean>();
  let done = false;
  const task = taskResult(
    () => {
      throw Error('offline');
    },
    'install_app',
    'abc',
    fromPartial({ appUrn: 'music:store', status: 'succeeded' }),
    undefined,
    () => ready.promise,
  ).then((result) => {
    done = true;
    return result;
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(done).toBe(false);
  ready.resolve(false);
  expect(await task).toContain('not ready yet');
});
