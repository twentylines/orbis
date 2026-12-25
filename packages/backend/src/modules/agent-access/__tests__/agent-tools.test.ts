import { fromPartial } from '@total-typescript/shoehorn';
import { expect, it, vi } from 'vitest';
import type { AgentApi } from '../agent-api';
import { checkInput } from '../agent-input';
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
