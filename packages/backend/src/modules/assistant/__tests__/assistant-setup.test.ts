import { it, expect } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { AssistantAction, AssistantMessage } from '@runtipi/common/schemas/assistant';
import { FirstSetup, firstSetup, setupTarget } from '../assistant-setup';
import { Secrets } from '../assistant-secrets';

const app = 'music:store';
const target = { app, id: 42, createdAt: 35 };
const message = fromPartial<AssistantMessage>({ id: 'answer' });
const card = fromPartial<AssistantAction>({
  state: 'done',
  approval: { tool: 'install_app', target: { id: app }, changes: [firstSetup('Music')] },
});
const plan = { effects: [], targets: [target] };
const secrets = new Secrets();
const peer = { id: 'other', pairing: 'server1', access: 'ask' as const, requiresConfirmation: false };
const check = (tool: string, input: Record<string, unknown> = {}, next = target) =>
  setupTarget({ tool, input: { app, ...input }, plan: { ...plan, targets: [next] }, era: 'a' });

it('keeps the original approval through automatic continuation and corrected calls, only on the same installation and paired server', () => {
  const setup = new FirstSetup();
  const suggestion = { tool: 'install_app', input: { app }, plan: { targets: [], effects: [] }, era: 'a', remote: peer };
  setup.record(message, card, suggestion, target);
  const approved = (next = target, remote = peer, answer = message, era = 'a') =>
    setup.includes(answer, { ...suggestion, remote, era, tool: 'app_request', input: { app, path: '/first' } }, next, secrets);
  expect(approved()).toBe(true);
  expect(approved(target, { ...peer, requiresConfirmation: true })).toBe(false);
  expect(approved({ ...target, id: 43 })).toBe(false);
  expect(approved({ ...target, createdAt: 36 })).toBe(false);
  expect(approved(target, { ...peer, pairing: 'server2' })).toBe(false);
  expect(approved(target, peer, { ...message, id: 'later' })).toBe(false);
  expect(approved(target, peer, message, 'b')).toBe(false);
  expect(setup.includes(message, { ...suggestion, remote: undefined }, target, secrets)).toBe(false);
  for (const action of [
    { ...card, state: 'failed' as const },
    { ...card, isAutomatic: true },
    fromPartial<AssistantAction>({ ...card, approval: { ...card.approval, changes: [{ ...firstSetup('Music'), setup: undefined }] } }),
  ]) {
    const other = new FirstSetup();
    other.record(message, action, suggestion, target);
    expect(other.includes(message, suggestion, target, secrets)).toBe(false);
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
    ['control_app', { action: 'start', app: 'other:store' }],
  ] as const)
    expect(check(name, input), name).toBeUndefined();
  for (const [tool, input] of [
    ['app_request', { path: '/configure', method: 'POST' }],
    ['app_request', { path: '/setup', method: 'PUT' }],
    ['write_app_file', { path: 'data/settings' }],
    ['run_in_app', { user: '1000', command: 'id' }],
    ['change_app_settings', { settings: { LANG: 'en' } }],
    ['control_app', { action: 'restart' }],
  ] as const)
    expect(check(tool, input)).toEqual(target);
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
