import path from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { agentTools } from '../agent-tools';
import { actions } from '../orbis-actions';

const direct: Record<string, string[]> = {
  set_server_settings: ['PATCH user-settings'],
  save_desktop_preferences: ['PUT desktop-preferences'],
  set_widget_layout: ['PUT widgets/places/:place'],
  change_windows: ['PUT desktop-preferences'],
  change_home: ['PUT desktop-preferences', 'PUT widgets/places/:place'],
  change_bars: ['PUT desktop-preferences'],
  set_wallpaper: ['PUT desktop-preferences'],
  change_desktop_icons: ['PUT desktop-preferences'],
  back_up_to_memory_lane: ['POST system-backups/history'],
  schedule_memory_lane: ['POST system-backups/history/schedule'],
  search_memory_lane: ['POST system-backups/history/search'],
  browse_memory_lane: ['POST system-backups/history/browse'],
  undo_look_change: ['PUT desktop-preferences', 'PUT widgets/places/:place'],
  check_widget: ['POST widgets/check'],
  save_widget_draft: ['POST widgets/drafts'],
  discard_widget_draft: ['DELETE widgets/drafts/:id'],
  install_widget: ['POST widgets/drafts/:id/approve'],
  remove_widget: ['DELETE widgets/own/:id'],
  set_app_overrides: ['PUT user-config/:urn', 'POST user-config/:urn/enable', 'POST user-config/:urn/disable'],
  set_theme: ['PUT themes/mine'],
  check_theme: ['POST themes/check'],
  install_store_theme: ['POST themes/catalogue/:id'],
  remove_theme: ['DELETE themes/:id'],
  publish_theme: ['POST themes/publishing/:id/request'],
  save_theme_draft: ['POST themes/drafts'],
  install_theme: ['POST themes/drafts/:id/approve'],
  discard_theme_draft: ['DELETE themes/drafts/:id'],
  back_up_app: ['POST backups/:urn/backup'],
  delete_app_backup: ['DELETE backups/:urn'],
  restart_orbis: ['POST host-updates/orbis/power'],
  review_server_restart: ['POST host-updates/restart/plan'],
  restart_server: ['POST host-updates/restart/apply'],
  check_system_updates: ['POST host-updates/packages/refresh'],
  review_system_updates: ['POST host-updates/packages/plan'],
  install_system_updates: ['POST host-updates/packages/apply'],
  review_orbis_update: ['POST host-updates/plan'],
  install_orbis_update: ['POST host-updates/apply'],
  set_automatic_updates: ['PUT host-updates/automatic', 'PUT host-updates/automatic/system'],
  install_app: ['POST app-lifecycle/:urn/install'],
  control_app: ['POST app-lifecycle/:urn/start', 'POST app-lifecycle/:urn/stop', 'POST app-lifecycle/:urn/restart'],
  uninstall_app: ['DELETE app-lifecycle/:urn/uninstall'],
  reset_app: ['POST app-lifecycle/:urn/reset'],
  restore_app_backup: ['POST app-lifecycle/:urn/restore'],
  update_app: ['PATCH app-lifecycle/:urn/update'],
  update_all_apps: ['PATCH app-lifecycle/update-all'],
  change_app_settings: ['PATCH app-lifecycle/:urn/update-config'],
  get_docker_app_logs: ['POST docker-apps/:id/logs'],
  control_docker_app: ['POST docker-apps/:id/power'],
  remove_docker_app: ['POST docker-apps/:id/uninstall'],
  refresh_app_stores: ['POST marketplace/pull'],
  add_app_store: ['POST marketplace/create'],
  change_app_store: ['PATCH marketplace/:id'],
  remove_app_store: ['DELETE marketplace/:id'],
  save_link: ['POST links', 'PATCH links/:id'],
  remove_link: ['DELETE links/:id'],
};

const excluded: Record<string, string[]> = {
  'Only the browser controls conversations, credentials and consent': [
    'PUT assistant',
    'PUT assistant/programs',
    'PUT assistant/favourites',
    'POST assistant/manage',
    'POST assistant/login',
    'POST assistant/finish',
    'DELETE assistant/conversations/:id',
    'POST assistant/unattended',
    'POST assistant/full',
    'PUT assistant/conversations/:id/mode',
    'POST assistant/conversations/:id/requests/:request',
    'POST assistant/conversations/:id/secrets/:name/reveal',
    'POST assistant/conversations/:id/compact',
    'DELETE assistant/conversations/:id/queued/:queued',
    'POST assistant/conversations/:id/queued/:queued/send',
    'POST assistant/conversations/:id/queued/:queued/steer',
    'POST assistant/messages',
    'POST assistant/conversations/:id/stop',
    'POST assistant/conversations/:id/actions/:action',
    'POST assistant/conversations/:id/actions/:action/reviewed',
    'POST agent-access',
  ],
  'Transport and browser lifecycle': [
    'POST assistant/tools',
    'POST mcp',
    'POST monitoring/presence',
    'POST app-windows',
    'POST desktop-preferences/onboarding',
  ],
  'Sign-in, authenticator secrets, device assertions and recovery stay on the device': [
    'POST auth/native-download-ticket',
    'POST auth/login',
    'PUT auth/passkeys/policy',
    'POST auth/passkeys/register/options',
    'POST auth/passkeys/register/verify',
    'POST auth/passkeys/remove',
    'POST auth/passkeys/login/options',
    'POST auth/passkeys/login/verify',
    'POST auth/verify-totp',
    'POST auth/register',
    'POST auth/logout',
    'POST auth/forward-auth',
    'PATCH auth/totp/get-uri',
    'POST auth/reset-password',
    'POST system-reset/passkey-options',
    'POST system-reset/recover',
    'POST system-backups/history/key',
    'POST system-backups/history/key/saved',
  ],
  'Only the owner manages the signing key, GitHub and public submissions': [
    'POST themes/publishing/github/connect',
    'POST themes/publishing/github/poll',
    'DELETE themes/publishing/github',
    'POST themes/publishing/:id/prepare',
    'POST themes/publishing/:id',
    'DELETE themes/publishing/:id/request',
    'POST themes/publishing/:id/withdraw',
    'POST themes/publishing/key/replace',
  ],
  'Signed peer protocols. App commands use the reviewed assistant protocol instead of unrestricted cluster commands': [
    'POST cluster/servers/:id/command',
    'POST cluster/peer',
    'POST cluster/settings-sync/peer',
    'POST cluster/platform-access/peer',
    'POST cluster/pairing/peer/request',
    'POST cluster/pairing/peer/reveal',
    'POST cluster/pairing/peer/recover',
    'POST cluster/pairing/peer/:action',
    'POST system-backups/transfers/peer/request',
    'POST system-backups/transfers/peer/reveal',
    'POST system-backups/transfers/peer/received',
    'POST system-backups/transfers/peer/request-status',
    'POST system-backups/transfers/peer/request-cancel',
    'POST system-backups/transfers/peer/request-file',
  ],
  'Browser file streams and upload sessions': [
    'POST themes',
    'POST backups/:urn/:filename/download',
    'POST backups/:urn/upload',
    'POST system-backups/:id/download',
    'POST system-backups/settings-bundles/:id/download',
    'POST system-backups/settings-bundles/imports',
    'PUT system-backups/settings-bundles/imports/:id/file',
    'POST system-backups/history/taken/:id/download',
    'POST system-backups/imports',
    'PUT system-backups/imports/:id/file',
  ],
  'Initial setup runs before the assistant is available': [
    'POST system-backups/setup/find',
    'POST system-backups/setup/open',
    'POST system-backups/setup/restore',
    'POST system-backups/setup/progress',
  ],
  'Use the single draft and installation-bound restore routes': ['DELETE themes/drafts', 'POST backups/:urn/restore'],
  'Development fixtures only': [
    'POST debug/seed',
    'POST debug/set-all-app-update-available',
    'POST debug/set-all-subnets-to-null',
    'POST debug/start-all-apps',
    'POST debug/backup-all-apps',
    'POST debug/increment-all-app-versions',
    'POST debug/uninstall-all-apps',
  ],
};

async function routes() {
  const { readdirSync, readFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = path.resolve(import.meta.dirname, '../../..');
  const found = new Set<string>();
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts') || file.includes('__tests__') || /\.(test|spec)\.ts$/.test(file)) continue;
    const source = readFileSync(path.join(root, file), 'utf8');
    if (!source.includes('@Controller')) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    function paths(node: ts.ClassDeclaration | ts.MethodDeclaration, pattern: RegExp) {
      return (ts.getDecorators(node) ?? []).flatMap(({ expression }) => {
        if (!ts.isCallExpression(expression)) return [];
        const name = expression.expression.getText(tree);
        if (!pattern.test(name)) return [];
        const arg = expression.arguments[0];
        const items = arg && ts.isArrayLiteralExpression(arg) ? arg.elements : [arg];
        return items.map((item) => {
          if (item && !ts.isStringLiteralLike(item)) throw new Error(`Review dynamic controller route in ${file}`);
          return { name, path: item?.text ?? '' };
        });
      });
    }
    for (const node of tree.statements.filter(ts.isClassDeclaration)) {
      for (const controller of paths(node, /^Controller$/)) {
        for (const method of node.members.filter(ts.isMethodDeclaration)) {
          for (const route of paths(method, /^(Post|Put|Patch|Delete)$/)) {
            const url = [controller.path, route.path].join('/').split('/').filter(Boolean).join('/');
            found.add(`${route.name.toUpperCase()} ${url}`);
          }
        }
      }
    }
  }
  return found;
}

it('accounts for every dashboard mutation, including new controllers', async () => {
  for (const tool of Object.keys(direct)) expect(agentTools, tool).toHaveProperty(tool);
  const catalog = Object.values(actions)
    .filter((action) => action.method !== 'GET')
    .map(({ method, route }) => `${method} ${route.slice(1)}`);
  const covered = new Set([...catalog, ...Object.values(direct).flat()]);
  const exceptions = Object.values(excluded).flat();
  for (const route of exceptions) expect(covered.has(route), route).toBe(false);
  expect([...(await routes())].sort()).toEqual([...new Set([...covered, ...exceptions])].sort());
});
