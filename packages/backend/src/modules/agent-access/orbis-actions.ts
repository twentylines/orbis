import { isRecord } from '@/common/values';
import { apiPath } from './agent-api';
import { ToolError } from './agent-input';
import { HIDDEN, hideSecretLines } from './agent-secrets';
import type { Tool } from './agent-tools';

type Action = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  route: string;
  query?: string[];
  body?: string;
};
const read = (route: string, ...query: string[]): Action => ({ method: 'GET', route, query });
const post = (route: string, body?: string): Action => ({ method: 'POST', route, body });
const put = (route: string, body: string): Action => ({ method: 'PUT', route, body });
const patch = (route: string, body?: string): Action => ({ method: 'PATCH', route, body });
const remove = (route: string): Action => ({ method: 'DELETE', route });

const actions: Record<string, Action> = {
  server_telemetry: read('/system/host-telemetry'),
  dashboard_telemetry: read('/system/telemetry'),
  resource_history: read('/system/history', 'range'),
  device_history: read('/system/host-history', 'range', 'device'),
  docker_integrations: read('/system/docker-integrations'),
  sentinel_status: read('/system/sentinel'),
  platform_access: read('/system/platform-access'),
  app_access: read('/system/platform-access/apps'),
  network_change: read('/user-settings/network/:id'),
  nearby_status: read('/nearby-discovery'),
  nearby_interfaces: read('/nearby-discovery/interfaces'),
  nearby_scan: post('/nearby-discovery/scan', '{interface} from nearby_interfaces'),
  nearby_policy: post('/nearby-discovery/policy', '{enabled: boolean}'),
  drive_test: post('/host-updates/drives/test', '{id, kind: short|extended|abort} from get_server drives'),
  review_drive_tools: post('/host-updates/drives/tools/plan'),
  install_drive_tools: post('/host-updates/drives/tools/apply', '{planId} from review_drive_tools'),
  package_changes: read('/host-updates/packages/changelog', 'name'),
  package_job: read('/host-updates/packages/job'),
  setup_package_updates: post('/host-updates/packages/setup'),
  release_channels: read('/system/orbis-release-channels'),
  release_history: read('/system/orbis-release-history', 'installed', 'target', 'channel'),
  release_compatibility: read('/host-updates/release-compatibility', 'tag'),
  change_channel: put(
    '/host-updates/channel',
    '{channel: stable|nightly, revision, acknowledgeNightly?: true} from release_channels. Nightly is Preview.',
  ),
  review_stable: post('/host-updates/channel/stable/plan', '{force?: boolean}'),
  install_stable: post(
    '/host-updates/channel/stable/apply',
    '{planId, force?: boolean} from review_stable. This can downgrade Orbis and disconnect MCP.',
  ),
  download_update: post('/host-updates/download', '{planId} from review_orbis_update'),
  recover_update: post('/host-updates/recover', '{jobId} from an interrupted update. MCP may disconnect.'),
  app_schedule: read('/host-updates/automatic/apps/:urn'),
  save_app_schedule: put('/host-updates/automatic/apps/:urn', '{mode: disabled|global|custom, time?: HH:MM only for custom}'),
  start_all_apps: post('/app-lifecycle/start-all'),
  stop_all_apps: post('/app-lifecycle/stop-all'),
  restart_all_apps: post('/app-lifecycle/restart-all'),
  cancel_app_job: post('/app-lifecycle/:urn/jobs/:requestId/cancel'),
  unfinished_update: read('/app-lifecycle/:urn/unfinished-update'),
  finish_update: post(
    '/app-lifecycle/:urn/unfinished-update',
    '{choice: back|keep, requestId, back?} from unfinished_update. Going back can discard changes.',
  ),
  skip_version: patch('/apps/:urn/ignore-version'),
  undo_skip_version: patch('/apps/:urn/unignore-version'),
  random_port: post('/apps/random-port'),
  app_sources: read('/marketplace/apps/:urn/sources'),
  template_changes: read('/apps/:urn/template/diff'),
  sync_template: post('/apps/:urn/template/sync'),
  create_custom_app: post('/custom-apps', '{name, config: Orbis Compose object with services}'),
  update_custom_app: patch('/custom-apps/:urn', '{config: Orbis Compose object with services}'),
  custom_app_metadata: patch('/custom-apps/:urn/metadata', '{data: metadata JSON string}'),
  docker_adoption: read('/docker-apps/:id/adoption/status'),
  prepare_adoption: post('/docker-apps/:id/adoption/prepare', '{appUrn, form}'),
  review_adoption: post('/docker-apps/:id/adoption/review', '{appUrn, installId} from preparation'),
  apply_adoption: post(
    '/docker-apps/:id/adoption/apply',
    '{appUrn, installId, reviewId, sourceWritersStopped: true} only after review and stopping all writers',
  ),
  cancel_adoption: post('/docker-apps/:id/adoption/cancel', '{appUrn, reviewId}'),
  task_alerts: read('/tasks/attention'),
  acknowledge_alerts: post('/tasks/attention', '{keys: observed task alert keys[]}'),
  wallpaper_info: read('/desktop-preferences/wallpaper/info'),
  remove_wallpaper: remove('/desktop-preferences/wallpaper'),
  system_backups: read('/system-backups'),
  cancel_system_backup: post('/system-backups/:id/cancel'),
  backup_imports: read('/system-backups/imports'),
  cancel_backup_import: post('/system-backups/imports/:id/cancel'),
  remove_backup_import: remove('/system-backups/imports/:id'),
  backup_restores: read('/system-backups/restores'),
  reuse_restore: post('/system-backups/restores/:id/reuse'),
  settings_backups: read('/system-backups/settings-bundles'),
  settings_imports: read('/system-backups/settings-bundles/imports'),
  settings_restores: read('/system-backups/settings-bundles/restores'),
  backup_transfers: read('/system-backups/transfers/requests'),
  cluster: read('/cluster'),
  create_cluster: post('/cluster/create', '{name, serverName}'),
  rename_cluster: put('/cluster', '{name, serverName}'),
  leave_cluster: remove('/cluster/membership'),
  remove_cluster_server: remove('/cluster/servers/:id'),
  cluster_sync: read('/cluster/settings-sync'),
  sync_receiving: put('/cluster/settings-sync/receiving', '{revision, categories} from cluster_sync'),
  sync_plan: put('/cluster/settings-sync/plans/:id', '{revision, categories, automatic, expected} from cluster_sync'),
  sync_automatic: put('/cluster/settings-sync/plans/:id/automatic', '{revision, automatic} from cluster_sync'),
  sync_now: post('/cluster/settings-sync/plans/:id/run', '{revision, expected} from cluster_sync'),
};

const parameters = (route: string) => Array.from(route.matchAll(/:(\w+)/g), (match) => match[1] as string);

function fields(value: unknown, allowed: string[]) {
  const result: Record<string, string> = {};
  if (value === undefined) return result;
  if (!isRecord(value)) throw new ToolError('Expected named parameters.');
  for (const [key, item] of Object.entries(value)) {
    if (!allowed.includes(key) || typeof item !== 'string' || !item || item.length > 512 || /[\0\r\n]/.test(item))
      throw new ToolError(`Supply text values only for: ${allowed.join(', ') || 'no fields'}.`);
    result[key] = item;
  }
  return result;
}

export const orbisActions: Record<string, Omit<Tool, 'access'>> = {
  list_orbis_actions: {
    title: 'List additional Orbis actions',
    description:
      'Find settings sync, app lifecycle, custom apps, Docker adoption, drives, network discovery, updates, backups, cluster and monitoring actions. Returns the expected parameters, query and body for each.',
    input: { search: { type: 'string', maxLength: 80 } },
    run: async ({ search }) =>
      Object.entries(actions)
        .filter(([name]) =>
          name.includes(
            String(search ?? '')
              .toLowerCase()
              .replaceAll(' ', '_'),
          ),
        )
        .map(([action, { method, route, body, query }]) => ({
          action,
          params: parameters(route),
          query,
          body,
          confirmationRequired: method !== 'GET',
        })),
  },
  run_orbis_action: {
    title: 'Run a named Orbis action',
    description:
      'Use list_orbis_actions first. Supply params as named text values (urn is name:store), query as text fields and body as described. Explain changes and wait for user confirmation before writing. Follow returned job ids. Never supply passwords or tokens.',
    input: {
      action: { type: 'string', enum: Object.keys(actions) },
      params: { type: 'object' },
      query: { type: 'object' },
      body: { type: 'object' },
      confirmation: { type: 'string', description: 'For a change, repeat the action name after user confirmation.' },
    },
    required: ['action'],
    destructive: true,
    run: async (input, { api }) => {
      const name = String(input.action);
      const action = Object.hasOwn(actions, name) ? actions[name] : undefined;
      if (!action) throw new ToolError('Unknown Orbis action.');
      const { method, route, query, body } = action;
      if (method !== 'GET' && input.confirmation !== name) throw new ToolError(`Confirm ${name} before making this change.`);
      if (body && !isRecord(input.body)) throw new ToolError(`Send body as ${body}.`);
      if (!body && input.body !== undefined) throw new ToolError('This action takes no body.');
      if (body && JSON.stringify(input.body).includes(HIDDEN)) throw new ToolError('Do not send hidden values back to Orbis.');
      const params = fields(input.params, parameters(route));
      if (Object.values(params).some((value) => /[\\/%?#]/.test(value))) throw new ToolError('Choose an identifier, not a path.');
      const path = apiPath(route, params, fields(input.query, query ?? []));
      const result = await api.call(method, path, body ? input.body : method === 'GET' || method === 'DELETE' ? undefined : {});
      if (name === 'template_changes' && isRecord(result)) {
        for (const field of ['template', 'current']) if (typeof result[field] === 'string') result[field] = hideSecretLines(result[field]);
      }
      return result;
    },
  },
};
