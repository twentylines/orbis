import { skipVersion, updateRule } from './update-schedules';
import { appContext, appStatus } from './addresses';
import type { InstalledApp } from './agent-tools';
import { matchesAction } from './action-search';
import { taskAttentionKey, taskAttentionLedgerSchema, type TaskRecord } from '@runtipi/common/schemas/task-history';
import { type Type } from 'arktype';
import { appUpdateRuleSchema } from '../host-updates/automatic-updates.model';
import { readBack } from './read-back';
import { schemaOf, validate } from './tool-fields';
import { normalizeNewUsername } from '../auth/username';
import { createCustomAppSchema, updateCustomAppSchema, updateAppMetadataDto } from '../custom-apps/dto/custom-apps.dto';
import { FinishUpdateBody } from '../app-lifecycle/dto/app-lifecycle.dto';
import { parse } from 'yaml';
import { Secrets } from '../assistant/assistant-secrets';
import { isRecord } from '@/common/values';
import { apiPath } from './agent-api';
import { readDesk, saveDesk, stateOf } from './desk';
import { checkInput, objectSchema, ToolError } from './agent-input';
import { HIDDEN, hideSecretLines, onlyPlace, hideSecretSettings } from './agent-secrets';
import type { Tool } from './agent-tools';

import { dashboardActions, type Action } from './dashboard-actions';
import type { AgentApi } from './agent-api';
import { laneAnswer, restoreRows, withNextStep } from './memory-lane-tools';
import { revisionOf } from '@/common/revision';

const schemas: Record<string, Type<unknown>> = {
  save_app_schedule: appUpdateRuleSchema,
  finish_update: FinishUpdateBody.schema,
  create_custom_app: createCustomAppSchema,
  update_custom_app: updateCustomAppSchema,
  custom_app_metadata: updateAppMetadataDto,
};
const read = (route: string, ...query: string[]): Action => ({ method: 'GET', route, query });
const post = (route: string, body?: string): Action => ({ method: 'POST', route, body });
const put = (route: string, body: string): Action => ({ method: 'PUT', route, body });
const patch = (route: string, body?: string): Action => ({ method: 'PATCH', route, body });
const remove = (route: string): Action => ({ method: 'DELETE', route });

export const actions: Record<string, Action> = {
  ...dashboardActions,
  health: read('/health'),
  user_context: read('/user-context'),
  assistant_enabled: { ...read('/assistant/enabled'), dashboard: true },
  failed_install_form: read('/app-lifecycle/:urn/jobs/:requestId/install-form'),
  theme_reference: read('/themes/reference'),
  sign_in_theme: read('/themes/sign-in'),
  theme_package: read('/themes/packages/:id'),
  theme_submission: read('/themes/publishing/:id/request'),
  widget_details: read('/widgets/own/:id'),
  widget_source: read('/widgets/sources/:name'),
  widget_data: read('/widgets/own/:id/data'),
  exchange_rates: read('/system/exchange-rates'),
  weather: read('/system/weather', 'latitude', 'longitude'),
  weather_places: read('/system/weather/places', 'name', 'zone'),
  guest_apps: read('/apps/guest'),
  guest_links: read('/links/guest'),
  enabled_stores: read('/marketplace/enabled'),
  app_job: read('/app-lifecycle/:urn/job', 'requestId'),
  install_recovery: read('/app-lifecycle/:urn/install-recovery'),
  app_config: read('/apps/:urn/config'),
  compose_changes: read('/apps/:urn/compose-diff'),
  config_changes: read('/apps/:urn/config-diff'),
  app_release_notes: read('/system/app-release-notes', 'source', 'version'),
  app_embedding: read('/apps/:urn/embedding-compatibility', 'destination', 'parentOrigin', 'refresh'),
  docker_embedding: read('/docker-apps/:id/embedding-compatibility', 'destination', 'parentOrigin'),
  paired_access: read('/cluster/platform-access/apps'),
  paired_status: {
    ...read('/cluster/servers/:id/read/:resource', 'range', 'device'),
    description:
      'Paired inventory and monitoring. Choose resource apps, build, release, update-status, sentinel, docker-apps, drives, containers, telemetry, history, host-telemetry, host-sensors, host-processes or host-history.',
  },
  settings_download_info: read('/system-backups/settings-bundles/:id/download-info'),
  server_telemetry: read('/system/host-telemetry'),
  dashboard_telemetry: read('/system/telemetry'),
  resource_history: read('/system/history', 'range'),
  device_history: read('/system/host-history', 'range', 'device'),
  docker_integrations: read('/system/docker-integrations'),
  sentinel_status: read('/system/sentinel'),
  platform_access: read('/system/platform-access'),
  app_access: {
    ...read('/system/platform-access/apps'),
    description: 'Private Tailscale HTTPS URLs by app with readiness or the reason access is unavailable.',
  },
  network_change: read('/user-settings/network/:id'),
  ssh_status: read('/host-updates/ssh'),
  ssh_access: {
    ...post('/host-updates/ssh'),
    fields: { enabled: { type: 'boolean', description: 'true needs the account password' } },
    required: ['enabled'],
    privateFields: ['password', 'totpCode'],
  },
  lockdown_status: read('/auth/lockdown'),
  lockdown_mode: {
    ...put('/auth/lockdown', ''),
    fields: {
      enabled: { type: 'boolean' },
      devices: { type: 'integer', description: 'How many locked devices start it, 1 to 20' },
      keepSignedIn: { type: 'boolean', description: 'false also signs everyone out, and only orbis unlock on the server ends it' },
    },
    required: ['enabled', 'devices', 'keepSignedIn'],
  },
  end_lockdown: remove('/auth/lockdown'),
  nearby_status: read('/nearby-discovery'),
  nearby_interfaces: read('/nearby-discovery/interfaces'),
  nearby_scan: post('/nearby-discovery/scan', '{interface} from nearby_interfaces'),
  nearby_policy: { ...post('/nearby-discovery/policy'), fields: { enabled: { type: 'boolean' } }, required: ['enabled'] },
  drive_test: {
    ...post('/host-updates/drives/test'),
    fields: {
      id: { type: 'string', description: 'Drive ID from get_server drives' },
      kind: { type: 'string', enum: ['short', 'extended', 'abort'] },
    },
    required: ['id', 'kind'],
  },
  review_drive_tools: post('/host-updates/drives/tools/plan'),
  install_drive_tools: post('/host-updates/drives/tools/apply', '{planId} from review_drive_tools'),
  package_changes: read('/host-updates/packages/changelog', 'name'),
  package_job: read('/host-updates/packages/job'),
  setup_package_updates: post('/host-updates/packages/setup'),
  release_channels: read('/system/orbis-release-channels'),
  release_history: read('/system/orbis-release-history', 'installed', 'target', 'channel'),
  release_compatibility: read('/host-updates/release-compatibility', 'tag'),
  change_channel: {
    fields: {
      channel: { type: 'string', enum: ['stable', 'nightly'] },
      revision: { type: 'string', maxLength: 64 },
      acknowledgeNightly: { type: 'boolean' },
    },
    required: ['channel', 'revision'],
    ...put('/host-updates/channel', '{channel: stable|nightly, revision, acknowledgeNightly?: true} from release_channels. Nightly is Preview.'),
  },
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
  task_alerts: { ...read('/tasks/attention'), description: 'Unacknowledged task failures and alert keys, plus acknowledged keys.' },
  acknowledge_alerts: post('/tasks/attention', '{keys: observed task alert keys[] from task_alerts}'),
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
  cluster: { ...read('/cluster'), description: 'Local server and paired server names, addresses, roles, arrangement and incoming assistant rights.' },
  create_cluster: post('/cluster/create', '{name, serverName}'),
  rename_cluster: put('/cluster', '{name, serverName}'),
  name_server: put('/cluster/server-name', '{name}, only while it is not paired'),
  leave_cluster: remove('/cluster/membership'),
  set_server_picture: put(
    '/cluster/servers/:id/look',
    '{look: {kind: "device", device: server|tower|mini|nas|laptop|desktop|board|router|console|phone|cloud|home, colour: slate|blue|teal|green|amber|orange|rose|violet} or null for the usual one}',
  ),
  wake_cluster_server: post('/cluster/servers/:id/wake'),
  remove_cluster_server: { ...remove('/cluster/servers/:id'), query: ['forget'] },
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

type Input = Record<string, unknown>;
export function actionFor(input: Input) {
  const name = input.action;
  const action = typeof name === 'string' && Object.hasOwn(actions, name) ? actions[name] : undefined;
  if (!action) throw new ToolError('Unknown Orbis action.');
  return action;
}

const safeRead = (action: Action) => action.method === 'GET' || action.review === true;
const externalOnly = new Set(['start_all_apps', 'stop_all_apps', 'restart_all_apps', 'create_custom_app']);
const reference = {
  type: 'string',
  pattern: '^\\{\\{secret:[\\w-]+\\}\\}$',
  description: 'Reference from ask_person for this action and field.',
} as const;

function prepare(input: Input, inside: boolean) {
  const name = String(input.action);
  const action = actionFor(input);
  if ((action.dashboard && !inside) || (inside && externalOnly.has(name))) throw new ToolError('This action is unavailable here.');
  if (!inside && !safeRead(action) && input.confirmation !== name) throw new ToolError(`Confirm ${name} before making this change.`);
  const params = fields(input.params, parameters(action.route));
  if (Object.values(params).some((value) => /[\\/%?#]/.test(value))) throw new ToolError('Choose an identifier, not a path.');
  const path = apiPath(action.route, params, fields(input.query, action.query ?? []));
  const proof = checkInput(input.proof, Object.fromEntries((action.privateFields ?? []).map((key) => [key, reference])));
  if (action.body && !isRecord(input.body)) throw new ToolError(`Send body as ${action.body}.`);
  if (!action.fields && !action.body && input.body !== undefined) throw new ToolError('This action takes no body.');
  const data = action.fields ? checkInput(input.body, action.fields, action.required) : isRecord(input.body) ? input.body : {};
  if (!action.upload && JSON.stringify(new Secrets().clean(data)) !== JSON.stringify(data))
    throw new ToolError('Keep credentials out of action bodies. Use private fields in Ask Orbis.');
  if (JSON.stringify(data).includes(HIDDEN)) throw new ToolError('Do not send hidden values back to Orbis.');
  if (JSON.stringify([data, params, input.query]).includes('{{secret:')) throw new ToolError('Use private references only in proof.');
  if (
    name === 'paired_status' &&
    ![
      'apps',
      'build',
      'release',
      'update-status',
      'sentinel',
      'docker-apps',
      'drives',
      'containers',
      'telemetry',
      'history',
      'host-telemetry',
      'host-processes',
      'host-sensors',
      'host-history',
    ].includes(String(params.resource))
  )
    throw new ToolError('Choose a resource from the paired_status description.');
  if (name === 'acknowledge_alerts') {
    data.version ??= 1;
    validate(taskAttentionLedgerSchema, data, 'Use keys from task_alerts.');
  }
  const schema = schemas[name];
  if (schema) validate(schema, data, `Send body as ${action.body}.`);
  if (name === 'custom_app_metadata') {
    try {
      if (!isRecord(JSON.parse(String(data.data)))) throw new Error();
    } catch {
      throw new ToolError('Send data as a JSON object encoded as text.');
    }
  }
  if (name === 'change_channel' && data.channel === 'nightly' && data.acknowledgeNightly !== true)
    throw new ToolError('Review the Preview warning before sending acknowledgeNightly set to true.');
  if (['change_username', 'change_password', 'finish_two_factor', 'disable_two_factor'].includes(name)) {
    const missing = action.privateFields?.filter((field) => !proof[field]);
    if (missing?.length)
      throw new ToolError(`Use ask_person with forAction ${name} for ${missing.join(', ')}. Send the returned private references in proof.`);
  }
  if (name === 'update_app_config') {
    try {
      parse(String(data.config));
    } catch {
      throw new ToolError('The Compose file is not valid YAML. Check indentation and service names.');
    }
  }
  if (name === 'change_username' && !normalizeNewUsername(String(data.newUsername))) throw new ToolError('Choose a valid username or email address.');
  if (name === 'set_account_security' && Object.keys(data).length === 1) throw new ToolError('Choose a capture or restore authentication setting.');
  if (name === 'change_ai_right' && Object.keys(data).length !== 1) throw new ToolError('Change one right at a time.');
  if (name === 'memory_lane_restore_app' && !/^[^/:\s.][^/:\s]*:[^/:\s.][^/:\s]*$/.test(String(data.app)))
    throw new ToolError('Choose one app by name:store, as get_memory_lane and list_apps name it.');
  return { name, action, path, data, params, proof };
}

async function accountPolicy(api: AgentApi, values: Input, proof: unknown) {
  const before = await api.get('/account-security');
  if (!isRecord(before) || values.expectedRevision !== before.revision)
    throw new ToolError('Read account_security again and send its current revision.');
  for (const key of ['requireCaptureAuthentication', 'requireRestoreAuthentication']) {
    values[key] ??= before[key] ?? false;
    if (before[key] && !values[key] && (!isRecord(proof) || !proof.password))
      throw new ToolError('Use ask_person with forAction set_account_security for the password before relaxing authentication.');
  }
  return before;
}

export async function actionEffects(input: Input, api: AgentApi) {
  const { name, action, params, data } = prepare(input, true);
  if (name === 'set_account_security') await accountPolicy(api, data, input.proof);
  if (name === 'change_channel') {
    const current = await api.get('/system/orbis-release-channels');
    if (!isRecord(current) || current.revision !== data.revision) throw new ToolError('Read release_channels again and send its current revision.');
    if (current.current === data.channel) throw new ToolError('Nothing changed because this channel is already selected.');
    if (current.requiresStableInstall && data.channel === 'stable') throw new ToolError('Review the Stable installation with review_stable first.');
  }
  if (name === 'save_app_schedule') {
    const current = await api.get('/host-updates/automatic/apps/:urn', params);
    if (isRecord(current) && current.available === false && data.mode !== 'disabled')
      throw new ToolError('Choose an installed store app with available automatic updates.');
  }
  const rows = [{ label: 'Action', value: name.replaceAll('_', ' ') }];
  for (const [label, value] of Object.entries({ ...params, ...data })) {
    rows.push({ label, value: label === 'base64' ? `File digest ${revisionOf(value)}` : typeof value === 'string' ? value : JSON.stringify(value) });
  }
  if (name === 'app_data_move') {
    const check = await api.post('/host-updates/app-data/check', {}, { folder: data.folder });
    if (!isRecord(check) || typeof check.from !== 'string' || typeof check.to !== 'string')
      throw new ToolError('Check the app data destination again.');
    const { from, to, disk, notes } = check;
    rows.push({ label: 'Move', value: JSON.stringify({ from, to, disk, notes }) });
  }
  if (name === 'restore_system_backup') {
    const check = await api.post('/system-backups/setup/check', {}, { importId: data.importId, manifestSha256: data.manifestSha256 });
    if (!isRecord(check) || !isRecord(check.source) || check.source.importId !== data.importId || check.source.manifestSha256 !== data.manifestSha256)
      throw new ToolError('Review this backup again.');
    const { version, apps, gone, notes, bytes, media, accounts } = check;
    rows.push({ label: 'Restore', value: JSON.stringify({ version, apps, gone, notes, bytes, media, accounts }) });
  }
  if (name === 'change_ai_right' && data.serverCommands)
    rows.push({ label: 'Permission', value: 'This connection can inspect the server and make supported repairs without further prompts.' });
  if (name === 'change_ai_right' && data.appOperations)
    rows.push({
      label: 'Permission',
      value: 'This connection can read and write app files, make app requests and run commands in apps, including on allowed paired servers.',
    });
  if (name === 'restore_settings_backup') rows.push({ label: 'Undo', value: 'Use undo_settings_restore with the completed restore id.' });
  if (action.loss) rows.push({ label: 'Data', value: 'Data may be deleted or replaced.' });
  if (name === 'memory_lane_restore_app' || name === 'memory_lane_restore_server') {
    const check = await api
      .post('/system-backups/history/check', {}, { moment: data.moment, app: data.app, ...(data.path !== undefined && { path: data.path }) })
      .catch(withNextStep);
    if (!isRecord(check) || check.moment !== data.moment || check.app !== (data.app ?? null) || check.path !== data.path)
      throw new ToolError('This moment changed. Read get_memory_lane and choose it again.');
    const unsafe = check.withoutSafety === true;
    if (unsafe && data.acceptWithoutSafety !== true)
      throw new ToolError(
        `Orbis cannot make a safety copy first, so what is there now would be lost. ${Array.isArray(check.notes) ? check.notes.join(' ') : ''} Tell the person. Only if they agree, send the same action again with acceptWithoutSafety true.`,
      );
    if (typeof check.reviewId !== 'string') throw new ToolError('This moment could not be checked. Read get_memory_lane and choose it again.');
    api.historyReviewId = check.reviewId;
    return [{ label: 'Action', value: name.replaceAll('_', ' ') }, ...(await restoreRows(api, check, { app: data.app, path: data.path, unsafe }))];
  }
  return rows;
}

function upload(field: string, data: Input) {
  const encoded = String(data.base64);
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.toString('base64') !== encoded) throw new ToolError('Provide a base64 file.');
  const form = new FormData();
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (field === 'jpeg' && !jpeg) throw new ToolError('Choose a JPEG image for this app.');
  form.append(field === 'jpeg' ? 'image' : field, new Blob([bytes], { type: jpeg ? 'image/jpeg' : 'application/octet-stream' }), String(data.name));
  return form;
}

/** The interface shows an uploaded picture at once, and lets go of a removed one. */
async function chosenPicture(api: AgentApi, result: unknown) {
  const desk = await readDesk(api);
  const { preferences } = structuredClone({ preferences: desk.preferences });
  const hash = desk.uploaded ?? null;
  if (hash) preferences.wallpaperMode = 'custom';
  if (!hash && !preferences.appearance?.wallpaperImage) return { ...(isRecord(result) && result), removed: true };
  preferences.appearance = { ...preferences.appearance, wallpaperImage: hash };
  return saveDesk(api, desk, { ...stateOf(desk), preferences }, hash ? undefined : 'The picture itself is gone. An undo cannot bring it back.');
}

function publicAnswer(result: unknown): unknown {
  if (Array.isArray(result)) return result.map(publicAnswer);
  if (!isRecord(result)) return result;
  return Object.fromEntries(
    Object.entries(result)
      .filter(([key]) => !['digits', 'recoveryKey', 'key', 'passphrase', 'password', 'totpCode'].includes(key))
      .map(([key, value]) => [key, publicAnswer(value)]),
  );
}

export const orbisActions: Record<string, Omit<Tool, 'access'>> = {
  list_orbis_actions: {
    title: 'List additional Orbis actions',
    description:
      'Search Memory Lane, backups, restores, transfers, app data, pairing, updates, settings, themes, network, accounts and monitoring. Also find app files, requests, commands and tools by name. Returns required permissions, and with search also the schemas.',
    input: { search: { type: 'string', maxLength: 80 } },
    prepares: true,
    run: async ({ search }, { inside }) =>
      Object.entries(actions)
        .filter(([name, action]) => (inside ? !externalOnly.has(name) : !action.dashboard) && matchesAction(search, name, action.route))
        .map(([action, definition]) => ({
          action,
          description: definition.description,
          params: parameters(definition.route),
          query: definition.query,
          body: definition.body,
          bodySchema: search
            ? schemas[action]
              ? schemaOf(schemas[action])
              : definition.fields && Object.keys(definition.fields).length
                ? objectSchema(definition.fields, definition.required)
                : undefined
            : undefined,
          privateFields: definition.privateFields,
          humanRequired: definition.human,
          confirmationRequired: !safeRead(definition),
        })),
  },
  run_orbis_action: {
    title: 'Run a named Orbis action',
    description:
      'Use list_orbis_actions first. For tool.* pass tool arguments in body. Otherwise supply params and query as named text values and body as described. Outside Orbis confirm writes by repeating the action in confirmation after user approval. privateFields take private references in proof under matching field names. Follow returned job ids.',
    input: {
      action: { type: 'string', maxLength: 80 },
      params: { type: 'object' },
      query: { type: 'object' },
      body: { type: 'object' },
      proof: { type: 'object' },
      confirmation: { type: 'string' },
    },
    required: ['action'],
    prepares: (input) => safeRead(actionFor(input)),
    destructive: true,
    run: async (input, { api, inside, resolveProof }) => {
      const { name, action, path, data, proof, params } = prepare(input, !!inside);
      if (name === 'save_app_schedule') return updateRule(api, params.urn, data);
      if (name === 'skip_version' || name === 'undo_skip_version') return skipVersion(api, params.urn, name === 'skip_version');
      const values = { ...data };
      const previous = name === 'set_account_security' ? await accountPolicy(api, values, proof) : undefined;

      if (Object.keys(proof).length) {
        if (!resolveProof) throw new ToolError('Ask for private values in Orbis.');
        const { key, ...credentials } = resolveProof();
        if (key !== undefined) values.key = key;
        if (action.nested) values.credentials = credentials;
        else Object.assign(values, credentials);
      }
      if (action.route === '/system-backups/history/back') Object.assign(values, { reviewId: api.historyReviewId, confirmation: 'replace' });
      if (name === 'memory_lane_place') values.folder ??= null;
      if (name === 'withdraw_theme') values.reason ??= null;
      const body = action.upload ? upload(action.upload, data) : ['GET', 'DELETE'].includes(action.method) ? undefined : values;
      if (name === 'task_alerts') {
        const [ledger, history] = await Promise.all([api.call(action.method, path), api.get('/tasks')]);
        if (!isRecord(ledger) || !Array.isArray(ledger.keys) || !isRecord(history) || !Array.isArray(history.tasks))
          throw new ToolError('Task alerts could not be read. Try list_tasks.');
        const seen = new Set(ledger.keys);
        return {
          ...ledger,
          open: (history.tasks as TaskRecord[]).flatMap((task) => {
            const key = taskAttentionKey(task);
            return key && !seen.has(key)
              ? [{ key, app: task.appUrn, status: task.status, action: task.action, error: task.error && hideSecretLines(task.error) }]
              : [];
          }),
        };
      }
      const verify: Record<string, { path: string; wanted: Input }> = {
        nearby_policy: { path: '/nearby-discovery', wanted: { enabled: data.enabled } },
        ssh_access: { path: '/host-updates/ssh', wanted: { enabled: data.enabled } },
        lockdown_mode: { path: '/auth/lockdown', wanted: { enabled: data.enabled, devices: data.devices, keepSignedIn: data.keepSignedIn } },
        change_channel: { path: '/system/orbis-release-channels', wanted: { current: data.channel } },
        set_account_security: {
          path: action.route,
          wanted: {
            requireCaptureAuthentication: values.requireCaptureAuthentication,
            requireRestoreAuthentication: values.requireRestoreAuthentication,
          },
        },
      };
      const check = verify[name];
      const read = async () => (check ? api.get(check.path, params) : null);
      const before = previous ?? (await read());
      if (check && !isRecord(before)) throw new ToolError('Read the current settings before trying again.');
      const result = await api.call(action.method, path, body).catch((error: unknown) => {
        if (!(error instanceof ToolError)) throw error;
        if (!action.privateFields?.includes('password') || !/password|sign in|code/i.test(error.message)) {
          if (name.startsWith('memory_lane_')) withNextStep(error);
          throw error;
        }
        throw new ToolError(
          `${error.message} Ask with ask_person, forAction ${name}, for the secret field password, and totpCode if the account uses codes. Then send this action again with proof {"password":"{{secret:name}}"}.`,
        );
      });
      if (name === 'upload_wallpaper' || name === 'remove_wallpaper') return chosenPicture(api, result);
      if (check && isRecord(before)) return { ...(isRecord(result) ? result : {}), ...(await readBack(check.wanted, before, read)) };
      if (name === 'guest_apps' && isRecord(result) && Array.isArray(result.installed)) {
        const context = await appContext(api);
        return (result.installed as InstalledApp[]).map((found) => ({
          app: found.info.urn,
          name: found.info.name,
          status: found.app?.status,
          ...appStatus(found, context),
        }));
      }
      if (name === 'guest_links' && isRecord(result) && Array.isArray(result.links))
        return result.links.map(({ url, iconUrl, ...link }) => ({ ...link, url: onlyPlace(url), iconUrl: onlyPlace(iconUrl) }));
      if (name === 'failed_install_form' && isRecord(result) && isRecord(result.form)) {
        const app = await api.get('/apps/:urn', params);
        if (!isRecord(app) || !isRecord(app.info)) throw new ToolError('Read get_app for the current form.');
        return { form: hideSecretSettings(result.form, Array.isArray(app.info.form_fields) ? app.info.form_fields : []) };
      }
      if (['template_changes', 'config_changes', 'compose_changes', 'app_config'].includes(name) && isRecord(result)) {
        for (const field of ['template', 'current', 'new', 'config'])
          if (typeof result[field] === 'string') result[field] = hideSecretLines(result[field]);
      }
      if (name.startsWith('tailscale_') && isRecord(result))
        return { phase: result.phase, ...(!!result.url && { next: 'Finish sign-in on the Orbis network page.' }) };
      return name.startsWith('pairing_') || name.includes('transfer') || name.startsWith('memory_lane_')
        ? publicAnswer(laneAnswer(name, result))
        : result;
    },
  },
};
