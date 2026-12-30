import { sharedSettings } from '@runtipi/common/schemas/cluster';
import type { ToolInput } from './agent-input';

export type Action = {
  description?: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  route: string;
  query?: string[];
  body?: string;
  fields?: ToolInput;
  required?: string[];
  privateFields?: string[];
  nested?: boolean;
  dashboard?: boolean;
  human?: boolean;
  upload?: 'image' | 'sound' | 'jpeg';
  loss?: boolean;
  review?: boolean;
};

const text = { type: 'string', maxLength: 4096 } as const;
const flag = { type: 'boolean' } as const;
const integer = { type: 'integer' } as const;
const object = { type: 'object' } as const;
const choice = (...values: string[]) => ({ type: 'string' as const, enum: values });
const dashboard = { dashboard: true };
const human = { ...dashboard, human: true };
const loss = { loss: true };
const password = ['password', 'totpCode'];
const archive = [...password, 'passphrase'];
const proof = { ...dashboard, privateFields: password };
const encrypted = { ...dashboard, privateFields: archive };
const credentials = { ...proof, nested: true };
const spot = { moment: text, app: text };
const file = { ...spot, path: text };
const unsafe = {
  acceptWithoutSafety: { ...flag, description: 'Only after the person agreed that what is there now is lost' },
  confirmation: { ...choice('replace'), description: 'Can be left out' },
};
const backup = { importId: text, manifestSha256: text };
const selection = { ...object, description: '{version:1, settings:boolean, dashboard:boolean, wallpapers:boolean, themes:boolean, timeMachine:[]}' };
const media = {
  name: { ...text, maxLength: 150, pattern: '^[^/\\\\\\x00-\\x1f]+$' },
  base64: { ...text, maxLength: 2 * 1024 * 1024 - 1024, description: 'File bytes in standard base64, no prefix.' },
};
const image = { upload: 'image' as const };
const review = { review: true };
const get = (route: string, options: Partial<Action> = {}): Action => ({ method: 'GET', route, ...options });
const send = (route: string, fields: ToolInput = {}, options: Partial<Action> = {}): Action => ({
  method: 'POST',
  route,
  fields,
  required: Object.keys(fields),
  ...options,
});
const put = (route: string, fields: ToolInput, options: Partial<Action> = {}) => send(route, fields, { method: 'PUT', ...options });
const patch = (route: string, fields: ToolInput, privateFields: string[]) => send(route, fields, { method: 'PATCH', ...human, privateFields });
const remove = (route: string, options: Partial<Action> = {}): Action => ({ method: 'DELETE', route, ...options });

export const dashboardActions: Record<string, Action> = {
  memory_lane_check: send('/system-backups/history/check', file, { ...review, required: ['moment'] }),
  memory_lane_take: send('/system-backups/history/take', file, { ...credentials, required: ['moment', 'path'] }),
  memory_lane_taken: get('/system-backups/history/taken/:id'),
  memory_lane_restore_app: send(
    '/system-backups/history/back',
    { ...file, path: { ...text, description: 'One file or folder such as data/notes.txt. Leave out for the whole app.' }, ...unsafe },
    { ...credentials, ...loss, required: ['moment', 'app'] },
  ),
  memory_lane_restore_server: send(
    '/system-backups/history/back',
    { moment: text, ...unsafe },
    { ...credentials, ...human, ...loss, required: ['moment'] },
  ),
  memory_lane_forget: send('/system-backups/history/forget', { moment: text }, { ...credentials, ...loss }),
  memory_lane_place: send(
    '/system-backups/history/place',
    {
      folder: { ...text, description: 'Absolute folder. Omit for the default location.' },
      acceptSameDisk: { ...flag, description: 'Only after the person agreed to a folder on the disk that also holds the apps' },
    },
    { ...credentials, required: [] },
  ),
  memory_lane_unlock: send('/system-backups/history/unlock', {}, { ...credentials, privateFields: [...password, 'key'] }),
  memory_lane_new: send('/system-backups/history/new', {}, { ...proof, ...loss }),
  memory_lane_cancel: send('/system-backups/history/:id/cancel'),

  make_system_backup: send('/system-backups', {}, { ...encrypted, ...human }),
  import_system_backup: send('/system-backups/:id/import', {}, proof),
  review_system_backup: send('/system-backups/imports/:id/review', {}, { ...dashboard, privateFields: ['passphrase'] }),
  check_system_restore: send('/system-backups/setup/check', backup, review),
  restore_system_backup: send('/system-backups/restores', { ...backup, confirmation: choice('replace-server') }, { ...proof, ...human, ...loss }),
  cancel_system_restore: send('/system-backups/restores/:id/cancel', {}, proof),
  remove_system_backup: remove('/system-backups/:id', loss),
  make_settings_backup: send('/system-backups/settings-bundles', { selection }, encrypted),
  remove_settings_backup: send('/system-backups/settings-bundles/:id/remove', {}, { ...proof, ...loss }),
  review_settings_backup: send('/system-backups/settings-bundles/imports/:id/review', {}, encrypted),
  remove_settings_import: send('/system-backups/settings-bundles/imports/:id/remove', {}, { ...proof, ...loss }),
  restore_settings_backup: send(
    '/system-backups/settings-bundles/imports/:id/restore',
    { selection: { ...object, description: '{version:1, reviewId, archiveSha256, contents: selected settings from review}' } },
    { ...encrypted, ...loss },
  ),
  undo_settings_restore: send('/system-backups/settings-bundles/restores/:id/rollback', {}, { ...proof, ...loss }),

  app_data: get('/host-updates/app-data'),
  app_data_check: send('/host-updates/app-data/check', { folder: text }, review),
  app_data_move: send('/host-updates/app-data/move', { folder: text }),
  app_data_cancel: send('/host-updates/app-data/cancel', { id: text }),
  app_data_go_on: send('/host-updates/app-data/go-on', { copy: flag }, loss),
  app_data_settle: send('/host-updates/app-data/settle'),
  app_data_remove_old: send('/host-updates/app-data/old/remove', { path: text }, loss),
  tailscale_status: get('/host-updates/tailscale/setup'),
  tailscale_setup: send('/host-updates/tailscale/setup'),
  cancel_orbis_update_backup: send('/host-updates/cancel', { jobId: text }, dashboard),
  completion_notice: send('/host-updates/completion-notice', { id: text }),
  upload_wallpaper: send('/desktop-preferences/wallpaper', media, image),
  custom_app_image: send('/custom-apps/:urn/image', { ...media, name: { ...media.name, description: 'JPEG image filename.' } }, { upload: 'jpeg' }),
  theme_sounds: get('/themes/sounds'),
  set_theme_sound: put('/themes/sounds/:event', media, { upload: 'sound' }),
  remove_theme_sound: remove('/themes/sounds/:event'),
  repair_themes: send('/themes/repair', {}, dashboard),
  withdraw_theme: put(
    '/themes/:id/withdrawn',
    { reason: { ...text, maxLength: 500, description: 'Omit to allow this theme again.' } },
    { ...dashboard, required: [] },
  ),
  update_app_config: send('/apps/:urn/config', { config: { ...text, maxLength: 262144 } }, loss),
  review_docker_removals: send('/docker-apps/removal-reviews', { ids: { type: 'array', items: text } }, review),
  acknowledge_welcome: send('/acknowledge-welcome', {}, { method: 'PATCH' }),

  cluster_arrangement: put(
    '/cluster/arrangement',
    { arrangement: choice('main', 'equal'), mainId: text, replaceLostMain: text },
    { ...dashboard, required: ['arrangement'] },
  ),
  cluster_separate_settings: put(
    '/cluster/separate',
    {
      separate: {
        type: 'array',
        items: choice(...sharedSettings),
        description: 'What this server keeps for itself among equal servers. The rest is shared.',
      },
    },
    { ...dashboard, required: ['separate'] },
  ),
  cluster_address: put('/cluster/address', { url: text }, dashboard),
  cluster_assistant_access: put('/cluster/servers/:id/assistant', { assistantFrom: choice('nobody', 'ask', 'all') }, human),
  pairing_requests: get('/cluster/pairing/requests', dashboard),
  pairing_tailnet_servers: get('/cluster/pairing/requests/tailnet', dashboard),
  pairing_request: send(
    '/cluster/pairing/requests',
    { url: text, name: text, confirmRequest: flag },
    { ...dashboard, required: ['url', 'confirmRequest'] },
  ),
  pairing_approve_incoming: send('/cluster/pairing/requests/incoming/:id/approve', {}, { ...proof, privateFields: [...password, 'digits'] }),
  pairing_approve_outgoing: send('/cluster/pairing/requests/outgoing/:id/approve', {}, { ...dashboard, privateFields: ['digits'] }),
  pairing_unlock_outgoing: send('/cluster/pairing/requests/outgoing/:id/unlock', {}, proof),
  pairing_reject: send('/cluster/pairing/requests/incoming/:id/reject', {}, proof),
  pairing_cancel: send('/cluster/pairing/requests/:direction/:id/cancel', {}, dashboard),
  request_backup_transfer: send('/system-backups/transfers/requests', { sourceOrigin: text, confirmRequest: flag }, proof),
  approve_backup_transfer: send(
    '/system-backups/transfers/requests/incoming/:id/approve',
    { encryption: choice('source-account-password', 'separate-passphrase') },
    { ...dashboard, privateFields: [...archive, 'digits'] },
  ),
  reject_backup_transfer: send('/system-backups/transfers/requests/incoming/:id/reject', {}, proof),
  cancel_incoming_transfer: send('/system-backups/transfers/requests/incoming/:id/cancel'),
  cancel_outgoing_transfer: send('/system-backups/transfers/requests/outgoing/:id/cancel'),

  sign_in: get('/auth/sign-in', {
    description: 'Who can sign in, roles and two-factor status, this account’s passkeys and policy, and guest dashboard access.',
  }),
  account_security: get('/account-security', { description: 'Current account backup and restore authentication policy with revision.' }),
  assistant_status: get('/assistant', {
    ...dashboard,
    description: 'Assistant availability, configured programs, models, permissions and preferences.',
  }),
  assistant_limits: get('/assistant/limits/:program', {
    ...dashboard,
    description: 'What is left of the plan of one connected AI program, in percent.',
  }),
  assistant_preferred: put(
    '/assistant/preferred',
    { choice: { ...object, description: '{program, model, effort, speed?} for new conversations. Leave out to use the last one again.' } },
    { ...dashboard, required: [] },
  ),
  assistant_favourite: put('/assistant/favourites', { program: text, model: text, favourite: flag }, dashboard),
  sign_out: send('/auth/logout', {}, human),
  set_account_security: put(
    '/account-security',
    { expectedRevision: integer, requireCaptureAuthentication: flag, requireRestoreAuthentication: flag },
    { ...proof, required: ['expectedRevision'] },
  ),
  change_username: send('/auth/username', { newUsername: text }, { ...dashboard, method: 'PATCH', privateFields: ['password'] }),
  change_password: patch('/auth/password', {}, ['currentPassword', 'newPassword']),
  finish_two_factor: patch('/auth/totp/setup', {}, ['code']),
  disable_two_factor: patch('/auth/totp/disable', {}, ['password']),
  ai_connections: get('/agent-access', dashboard),
  disconnect_ai: remove('/agent-access/:id', dashboard),
  change_ai_right: put(
    '/agent-access/:id/rights',
    { publishThemes: flag, appOperations: flag, serverCommands: flag },
    { ...proof, ...human, required: [] },
  ),
  reset_server: send(
    '/system-reset',
    { accounts: choice('keep', 'remove'), eraseApps: flag, method: choice('password') },
    { ...human, ...loss, required: ['accounts', 'method'], privateFields: [...password, 'confirmation'] },
  ),
};
