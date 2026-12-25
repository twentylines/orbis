import { fromPartial } from '@total-typescript/shoehorn';
import { expect, it, vi } from 'vitest';
import type { AgentApi } from '../agent-api';
import { checkInput } from '../agent-input';
import { agentEffects } from '../agent-effects';
import { agentTools } from '../agent-tools';

const app = 'demo:store';
const task = 'a'.repeat(36);
const drive = `drive:${'a'.repeat(24)}`;

const run = async (name: string, input: Record<string, unknown>) => {
  const sent: unknown[] = [];
  const method =
    (verb: string) =>
    async (...values: unknown[]) => {
      sent.push(verb, ...values);
    };
  const api = fromPartial<AgentApi>({ get: method('GET'), post: method('POST'), put: method('PUT'), patch: method('PATCH') });
  const tool = agentTools[name];
  if (!tool) throw new Error(`There is no ${name}.`);
  await tool.run(checkInput(input, tool.input ?? {}, tool.required), fromPartial({ api, logs: vi.fn() }));
  return sent;
};

it.each([
  ['control_all_apps', { action: 'stop' }, ['POST', '/app-lifecycle/:action', { action: 'stop-all' }]],
  ['cancel_task', { app, task }, ['POST', '/app-lifecycle/:urn/jobs/:task/cancel', { urn: app, task }]],
  ['skip_app_update', { app }, ['PATCH', '/apps/:urn/:change', { urn: app, change: 'ignore-version' }]],
  ['skip_app_update', { app, skip: false }, ['PATCH', '/apps/:urn/:change', { urn: app, change: 'unignore-version' }]],
  ['set_app_automatic_updates', { app, mode: 'off' }, ['PUT', '/host-updates/automatic/apps/:urn', { urn: app }, { mode: 'disabled' }]],
  [
    'set_app_automatic_updates',
    { app, mode: 'own time', time: '03:30' },
    ['PUT', '/host-updates/automatic/apps/:urn', { urn: app }, { mode: 'custom', time: '03:30' }],
  ],
  ['change_settings', { maxBackups: 3 }, ['PATCH', '/user-settings', {}, { maxBackups: 3 }]],
  ['test_drive', { drive, test: 'short' }, ['POST', '/host-updates/drives/test', {}, { id: drive, kind: 'short' }]],
  ['create_custom_app', { name: 'demo', compose: '{}' }, ['POST', '/custom-apps', {}, { name: 'demo', config: '{}' }]],
])('%s uses the route of the dashboard', async (name, input, sent) => {
  expect(await run(name, input)).toEqual(sent);
});

it.each([
  ['change_settings', {}],
  ['change_settings', { domain: 'evil.test' }],
  ['change_settings', { maxBackups: 1000 }],
  ['set_app_automatic_updates', { app, mode: 'own time' }],
  ['set_app_automatic_updates', { app, mode: 'off', time: '03:30' }],
  ['test_drive', { drive: '/dev/sda', test: 'short' }],
  ['control_all_apps', { action: 'uninstall' }],
])('%s refuses what the dashboard would not offer', async (name, input) => {
  await expect(run(name, input)).rejects.toThrow();
});

it('can show what every changing tool would do', () => {
  const changing = Object.entries(agentTools).flatMap(([name, { access, prepares }]) => (access === 'view' || prepares ? [] : [name]));
  expect(Object.keys(agentEffects).sort()).toEqual(changing.sort());
});

const urn = 'demo:store';
const answers: Record<string, unknown> = {
  '/apps/:urn': {
    app: { status: 'running', version: 1, openPort: true, port: 8080, exposed: false, config: { USERNAME: 'me', LOGIN: 'old', maxBackups: 2 } },
    info: {
      name: 'Demo',
      version: '1.0',
      port: 8080,
      form_fields: [
        { env_variable: 'USERNAME', type: 'text', label: 'Name' },
        { env_variable: 'LOGIN', type: 'password', label: 'Password' },
      ],
    },
    metadata: { latestVersion: 2, latestDockerVersion: '1.1' },
  },
  '/api/app-context': { userSettings: { localDomain: 'home.test', maxBackups: 3, guestDashboard: false } },
  '/apps/installed': {
    installed: [
      { app: { status: 'running', version: 1 }, info: { name: 'Demo' }, metadata: { latestVersion: 2 } },
      { app: { status: 'running', version: 1, ignoredVersion: 2 }, info: { name: 'Skipped' }, metadata: { latestVersion: 2 } },
      { app: { status: 'stopped', version: 2 }, info: { name: 'Quiet' }, metadata: { latestVersion: 2 } },
    ],
  },
  '/links': { links: [{ id: 1, title: 'Old', url: 'https://a.test', isVisibleOnGuestDashboard: false }] },
  '/host-updates/automatic': { settings: { orbis: { enabled: true }, apps: { enabled: false }, schedule: { time: '03:00' } } },
  '/host-updates/automatic/system': { settings: { enabled: false } },
  '/host-updates/automatic/apps/:urn': { rule: { mode: 'disabled' }, shared: { time: '03:00' }, available: true },
  '/backups/:urn': { data: [{ id: 'one.tar.gz', date: Date.UTC(2026, 0, 2, 3, 4) }], lastPage: 1 },
};
const effects = async (name: string, input: Record<string, unknown>) => {
  const get = async (route: string) => answers[route];
  const api = fromPartial<AgentApi>({ get, call: (_method: string, route: string) => get(route) });
  return (await agentEffects[name]?.(input, api))?.map(({ label, value }) => `${label}: ${value}`);
};

it.each([
  [
    'change_app_settings',
    { app: urn, settings: { openPort: false, exposedLocal: true, LOGIN: 'new', USERNAME: 'me' } },
    [
      `App: ${urn}`,
      'Port open on this network: 8080 → None',
      'Local address: None → demo-store.home.test',
      'Password: Hidden → new',
      'Everything else: Stays as it is',
      'Used: After the next restart of the app',
    ],
  ],
  [
    'update_app',
    { app: urn },
    [`App: ${urn}`, 'Version: 1.0 → 1.1', 'Backup first: Yes', 'Backups that are kept: The last 2, older ones are deleted'],
  ],
  ['update_app', { app: urn, back_up: false }, [`App: ${urn}`, 'Version: 1.0 → 1.1', 'Backup first: No']],
  ['update_all_apps', {}, ['Apps: Demo', 'Backup first: Yes', 'Backups that are kept: As set for each app, older ones are deleted']],
  ['control_all_apps', { action: 'stop' }, ['Apps: Demo, Skipped']],
  ['control_all_apps', { action: 'start' }, ['Apps: Quiet']],
  ['save_link', { id: 1, title: 'New' }, ['Title: Old → New', 'Everything else: Stays as it is']],
  [
    'save_link',
    { title: 'New', url: 'https://b.test' },
    ['Title: New', 'Address: https://b.test', 'Description: Empty', 'Picture: Empty', 'On the guest dashboard: No'],
  ],
  [
    'change_settings',
    { guestDashboard: true, maxBackups: 0 },
    ['Dashboard for visitors who are not signed in: No → Yes', 'Backups that are kept for each app: The last 3, older ones are deleted → All'],
  ],
  ['set_automatic_updates', { apps: true }, ['Apps update by themselves: No → Yes', 'Everything else: Stays as it is']],
  [
    'restore_app_backup',
    { app: urn, backup: 'one.tar.gz' },
    [`App: ${urn}`, 'Backup: one.tar.gz', 'Made: 2026-01-02 03:04 UTC', 'Current app data: Is replaced', 'Backup first: No'],
  ],
])('%s shows all that would really apply', async (name, input, rows) => {
  expect(await effects(name, input)).toEqual(rows);
});

it.each([
  ['install_app', { app: urn }],
  ['delete_app_backup', { app: urn, backup: 'gone.tar.gz' }],
  ['change_app_settings', { app: urn, settings: { USERNAME: 'me' } }],
  ['remove_link', { id: 9 }],
])('%s is not suggested when it could not do anything', async (name, input) => {
  await expect(effects(name, input)).rejects.toThrow();
});
