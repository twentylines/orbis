import { it, expect } from 'vitest';
import { automatic, similarity } from '../assistant-policy';
import type { Suggestion } from '../assistant-store';
import type { AssistantAction } from '@runtipi/common/schemas/assistant';

it.each([
  ['control_app', {}, true],
  ['install_app', {}, true],
  ['change_app_settings', { settings: { name: 'music' } }, true],
  ['change_app_settings', { settings: { openPort: true } }, false],
  ['change_app_settings', { settings: { exposed: true } }, false],
  ['change_app_settings', { settings: { domain: 'music.test' } }, false],
  ['app_request', { method: 'POST' }, true],
  ['app_request', { method: 'DELETE' }, false],
  ['run_in_app', { command: 'rm file' }, false],
  ['run_in_app', { command: 'id' }, true],
  ['write_app_file', {}, true],
  ['save_link', {}, true],
  ['back_up_app', {}, true],
  ['refresh_app_stores', {}, true],
  ...[
    'activate_theme',
    'install_theme',
    'approve_widget',
    'remove_link',
    'reset_app',
    'restore_app_backup',
    'uninstall_app',
    'delete_app_backup',
    'set_app_overrides',
    'install_system_updates',
    'install_orbis_update',
    'run_on_server',
    'restart_server',
    'change_app_store',
    'remove_app_store',
    'add_app_store',
  ].map((tool) => [tool, {}, false] as const),
] as const)('decides %s in all three modes', (tool, input, allowed) => {
  const suggestion: Suggestion = { tool, input, plan: { effects: [], targets: [] }, era: 'test' };
  const action = {
    title: 'Do this',
    approval: { access: { complete: true, network: [], addresses: [], folders: [] } },
  } as unknown as AssistantAction;
  expect(automatic('ask', action, suggestion, [])).toBe(false);
  expect(automatic('auto', action, suggestion, [])).toBe(allowed);
  expect(automatic('ask', action, suggestion, [similarity(suggestion)])).toBe(allowed);
  expect(automatic('full', action, suggestion, [])).toBe(true);
  expect(automatic('full', action, { ...suggestion, personal: true }, [])).toBe(false);
  expect(automatic('auto', action, { ...suggestion, transfer: true }, [])).toBe(false);
});
