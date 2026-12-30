import { fromPartial } from '@total-typescript/shoehorn';
import { AssistantToolsController } from '../../assistant/assistant-tools.controller';
import { rules } from '../../assistant/assistant-text';
import { operationTools } from '../mcp-operations';
import { conversationKeys } from '../conversation-keys';
import { McpService, type Agent } from '../mcp.service';
import { serverChanges } from '../server-settings';
import { checkInput, type ToolInput } from '../agent-input';
import path from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { agentTools } from '../agent-tools';
import { actions } from '../orbis-actions';

const direct: Record<string, string[]> = {
  get_server: [
    'GET app-context',
    'GET system/build',
    'GET system/load',
    'GET system/host-processes',
    'GET system/host-sensors',
    'GET system/drives',
    'GET system/containers',
    'GET system/installed-software',
  ],
  list_apps: ['GET apps/installed'],
  get_app: ['GET apps/:urn'],
  list_app_backups: ['GET backups/:urn'],
  get_updates: [
    'GET host-updates/status',
    'GET host-updates/automatic',
    'GET host-updates/automatic/system',
    'GET host-updates/restart',
    'GET system/orbis-release',
  ],
  list_system_updates: ['GET host-updates/packages'],
  list_app_stores: ['GET marketplace/all'],
  list_tasks: ['GET tasks'],
  list_docker_apps: ['GET docker-apps'],
  review_docker_app_removal: ['GET docker-apps/:id/uninstall'],
  list_links: ['GET links'],
  search_apps: ['GET marketplace/apps/search'],
  get_app_overrides: ['GET user-config/:urn'],
  get_desktop_preferences: ['GET desktop-preferences', 'GET desktop-preferences/onboarding'],
  list_themes: ['GET themes', 'GET themes/drafts', 'GET themes/publishing'],
  get_look: ['GET themes/mine', 'GET themes/:id/colours'],
  get_theme_guide: ['GET themes/guide'],
  get_theme: ['GET themes/packages/:id/files'],
  review_theme_draft: ['GET themes/drafts/:id'],
  review_store_theme: ['GET themes/catalogue/:id'],
  search_theme_store: ['GET themes/catalogue'],
  list_widgets: ['GET widgets'],
  get_widget: ['GET widgets/own/:id/files'],
  get_widget_guide: ['GET widgets/guide'],
  review_widget_draft: ['GET widgets/drafts/:id'],
  get_widget_layout: ['GET widgets/places'],
  set_server_settings: ['PATCH user-settings'],
  save_desktop_preferences: ['PUT desktop-preferences'],
  set_widget_layout: ['PUT widgets/places/:place'],
  change_windows: ['PUT desktop-preferences'],
  change_home: ['PUT desktop-preferences', 'PUT widgets/places/:place'],
  change_bars: ['PUT desktop-preferences'],
  set_wallpaper: ['PUT desktop-preferences', 'POST desktop-preferences/wallpaper/web'],
  change_desktop_icons: ['PUT desktop-preferences'],
  change_desktop_widgets: ['PUT desktop-preferences'],
  back_up_to_memory_lane: ['POST system-backups/history'],
  schedule_memory_lane: ['POST system-backups/history/schedule'],
  search_memory_lane: ['POST system-backups/history/search'],
  browse_memory_lane: ['POST system-backups/history/browse'],
  get_memory_lane: ['GET system-backups/history'],
  get_home: ['GET desktop-preferences', 'GET widgets/places'],
  check_widget: ['POST widgets/check'],
  save_widget_draft: ['POST widgets/drafts'],
  discard_widget_draft: ['DELETE widgets/drafts/:id'],
  install_widget: ['POST widgets/drafts/:id/approve'],
  remove_widget: ['DELETE widgets/own/:id'],
  set_app_overrides: ['PUT user-config/:urn', 'POST user-config/:urn/enable', 'POST user-config/:urn/disable'],
  choose_look: ['PUT themes/mine'],
  change_colours: ['POST themes/:id/copy', 'PUT themes/:id/colours'],
  check_theme: ['POST themes/check'],
  install_store_theme: ['POST themes/catalogue/:id'],
  remove_theme: ['DELETE themes/:id'],
  publish_theme: ['POST themes/publishing/:id/request'],
  clone_theme: ['GET themes/mine', 'POST themes/drafts/clone'],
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
  install_app: ['POST app-lifecycle/:urn/install', 'POST app-lifecycle/:urn/ports'],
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
    'POST assistant/files',
    'DELETE assistant/files/:id',
    'GET assistant/files/:id/picture',
    'GET assistant/files/:id/download',
    'POST assistant/files/:id/open',
    'GET assistant/running',
    'GET assistant/conversations',
    'GET assistant/running',
    'GET assistant/conversations/:id',
    'PUT assistant',
    'PUT assistant/programs',
    'POST assistant/manage',
    'POST assistant/login',
    'POST assistant/finish',
    'DELETE assistant/conversations/:id',
    'POST assistant/unattended',
    'POST assistant/full',
    'POST assistant/root',
    'PUT assistant/conversations/:id/mode',
    'POST assistant/conversations/:id/requests/:request',
    'POST assistant/conversations/:id/secrets/:name/reveal',
    'POST assistant/conversations/:id/compact',
    'DELETE assistant/conversations/:id/queued/:queued',
    'POST assistant/conversations/:id/queued/:queued/send',
    'POST assistant/conversations/:id/queued/:queued/steer',
    'POST assistant/messages',
    'POST assistant/prepare',
    'POST assistant/conversations/:id/stop',
    'POST assistant/conversations/:id/actions/:action',
    'POST assistant/conversations/:id/actions/:action/reviewed',
    'POST assistant/conversations/:id/actions/:action/claim',
    'POST agent-access',
  ],
  'Transport and browser lifecycle': [
    'GET app-windows/access',
    'GET i18n/locales/:ns/:lng.json',
    'GET auth/traefik',
    'POST assistant/tools',
    'POST mcp',
    'POST monitoring/presence',
    'POST app-windows',
    'POST desktop-preferences/onboarding',
  ],
  'Sign-in, authenticator secrets, device assertions and recovery stay on the device': [
    'GET auth/passkeys/availability',
    'GET auth/passkeys',
    'GET auth/passkeys/policy',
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
    'POST auth/forward-auth',
    'PATCH auth/totp/get-uri',
    'POST auth/reset-password',
    'GET auth/devices',
    'PUT auth/devices',
    'DELETE auth/devices',
    'DELETE auth/devices/:id',
    'GET auth/lock',
    'DELETE auth/devices/locked',
    'DELETE auth/devices/locked/:id',
    'POST system-reset/passkey-options',
    'POST system-reset/recover',
    'POST system-backups/history/key',
    'POST system-backups/history/key/saved',
  ],
  'Only the owner manages the signing key, GitHub and public submissions': [
    'GET themes/publishing/github',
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
    'POST cluster/servers/:id/memory-lane',
    'POST cluster/servers/:id/memory-lane/back',
    'POST cluster/peer',
    'POST cluster/settings-sync/peer',
    'POST cluster/platform-access/peer',
    'POST cluster/pairing/peer/request',
    'POST cluster/pairing/peer/reveal',
    'POST cluster/pairing/peer/recover',
    'POST cluster/pairing/peer/hello',
    'POST cluster/pairing/peer/allow',
    'POST cluster/pairing/peer/:action',
    'POST system-backups/transfers/peer/request',
    'POST system-backups/transfers/peer/reveal',
    'POST system-backups/transfers/peer/received',
    'POST system-backups/transfers/peer/request-status',
    'POST system-backups/transfers/peer/request-cancel',
    'POST system-backups/transfers/peer/request-file',
  ],
  'Browser file streams and upload sessions': [
    'GET system/certificate',
    'GET backups/:urn/:filename/download',
    'GET system-backups/settings-bundles/:id/download',
    'GET cluster/servers/:id/icon',
    'GET cluster/servers/:id/picture',
    'GET cluster/servers/:id/memory-lane/:moment/wallpaper/:hash',
    'GET desktop-preferences/wallpaper',
    'GET marketplace/apps/:urn/image',
    'GET themes/catalogue/:id/pictures/:sha256',
    'GET themes/files/:digest/*file',
    'GET themes/publishing/files/:digest',
    'GET themes/sounds/files/:digest',
    'GET widgets/own/:id/files/:digest/*file',
    'POST themes',
    'POST backups/:urn/:filename/download',
    'POST backups/:urn/upload',
    'POST system-backups/:id/download',
    'POST system-backups/settings-bundles/:id/download',
    'POST system-backups/settings-bundles/imports',
    'PUT system-backups/settings-bundles/imports/:id/file',
    'GET system-backups/history/run',
    'GET system-backups/history/:id/desk',
    'GET system-backups/history/:id/wallpaper/:hash',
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
          for (const route of paths(method, /^(Get|Post|Put|Patch|Delete)$/)) {
            const url = [controller.path, route.path].join('/').split('/').filter(Boolean).join('/');
            found.add(`${route.name.toUpperCase()} ${url}`);
          }
        }
      }
    }
  }
  return found;
}

it('accounts for every dashboard route, including new controllers', async () => {
  for (const tool of Object.keys(direct)) expect(agentTools, tool).toHaveProperty(tool);
  const catalog = Object.values(actions).map(({ method, route }) => `${method} ${route.slice(1)}`);
  const covered = new Set([...catalog, ...Object.values(direct).flat()]);
  const exceptions = Object.values(excluded).flat();
  for (const route of exceptions) expect(covered.has(route), route).toBe(false);
  expect([...(await routes())].sort()).toEqual([...new Set([...covered, ...exceptions])].sort());
});

const desktopAndMemoryLane = {
  save_desktop_preferences: [
    'server-name',
    'time-format',
    'weather',
    'text-size',
    'transparency',
    'panel-opacity',
    'panel-blur',
    'motion',
    'surfaces',
    'energy-saving',
    'density',
    'reset-customisation',
  ],
  make_settings_backup: ['customisation-file'],
  set_wallpaper: ['wallpaper', 'wallpaper-dim', 'wallpaper-blur'],
  change_bars: ['menu-style', 'menu-bar'],
  change_windows: ['opening-apps'],
  get_memory_lane: ['memory-lane'],
  make_system_backup: ['server-backups'],
  restore_system_backup: ['restore-backup'],
  request_backup_transfer: ['server-transfer'],
};
const themesAndColours = {
  save_desktop_preferences: [
    'colour-mode',
    'dark-mode',
    'oled-dark-mode',
    'light-mode',
    'colour-preset',
    'auto-colours',
    'theme-colour',
    'accent-colour',
  ],
  choose_look: ['theme-packs'],
};
const serverSettings = {
  reset_server: ['system-reset'],
  set_server_settings: [
    'time-zone',
    'local-domain',
    'guest-dashboard',
    'advanced-settings',
    'persist-proxy',
    'http-port',
    'https-port',
    'internal-ip',
    'listen-ip',
    'external-domain',
    'backup-limit',
    'event-timeout',
    'forward-auth',
    'trusted-proxies',
    'app-update-backups',
    'orbis-update-backups',
  ],
  app_data_move: ['app-data-path'],
  add_app_store: ['store-sources'],
  change_channel: ['release-channel'],
  set_automatic_updates: ['automatic-updates', 'store-app-updates'],
  review_system_updates: ['system-updates'],
  change_username: ['username'],
  change_password: ['password'],
  tailscale_setup: ['tailscale'],
  docker_integrations: ['docker-integrations'],
  ai_connections: ['orbis-integration'],
  assistant_status: ['assistant'],
  get_server: ['https-setup', 'server-hardware', 'installed-software'],
  sign_in: ['passkeys', 'stay-signed-in', 'signed-in-devices'],
  set_account_security: ['password-questions'],
  disable_two_factor: ['two-factor'],
  pairing_request: ['cluster-pairing'],
  nearby_policy: ['nearby-visibility'],
  ssh_access: ['ssh'],
  lockdown_mode: ['lockdown'],
  sync_plan: ['settings-sync'],
  sentinel_status: ['sentinel-recovery'],
  get_app_logs: ['system-logs'],
};
it('requires a named tool or action for every Settings entry', async () => {
  const { readFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
  const source = readFileSync(
    path.resolve(import.meta.dirname, '../../../../../frontend/src/modules/settings/helpers/settings-catalogue.ts'),
    'utf8',
  );
  const tree = ts.createSourceFile('settings-catalogue.ts', source, ts.ScriptTarget.Latest);
  const catalogue = tree.statements
    .filter(ts.isVariableStatement)
    .flatMap((s) => s.declarationList.declarations)
    .find((d) => d.name.getText(tree) === 'settingsCatalogue')?.initializer;
  if (!catalogue || !ts.isArrayLiteralExpression(catalogue)) throw new Error('Review the Settings catalogue structure.');
  const ids = catalogue.elements.map((entry) => {
    const id = ts.isObjectLiteralExpression(entry) && entry.properties.find((p) => p.name?.getText(tree) === 'id');
    if (!id || !ts.isPropertyAssignment(id) || !ts.isStringLiteralLike(id.initializer)) throw new Error('Review the new Settings entry.');
    return id.initializer.text;
  });
  const paths = [desktopAndMemoryLane, themesAndColours, serverSettings].flatMap((group) =>
    Object.entries(group).flatMap(([tool, settings]) => {
      expect(Object.hasOwn(agentTools, tool) || Object.hasOwn(actions, tool), tool).toBe(true);
      return settings;
    }),
  );
  expect(paths.sort()).toEqual(ids.sort());
});

type Advertised = { name: string; description: string; inputSchema: { properties: ToolInput } };
async function askOrbis() {
  const mcp = new McpService(fromPartial({}), fromPartial({ getTranslation: async () => ({}) }), fromPartial({ info: vi.fn(), error: vi.fn() }));
  const agent: Agent = { userId: 1, name: 'Assistant', port: 1, access: 'full', rights: [], person: fromPartial({ used: vi.fn() }) };
  const controller = new AssistantToolsController(
    mcp,
    fromPartial({ getUserById: async () => fromPartial({ operator: true }), getFirstOperator: async () => fromPartial({ id: 1 }) }),
  );
  const grant = conversationKeys.issue(agent);
  const json = vi.fn();
  try {
    await controller.tools(
      fromPartial({ headers: { authorization: 'Bearer ' + grant.key }, socket: fromPartial({ localPort: 1 }) }),
      fromPartial({ status: vi.fn().mockReturnValue({ json }), setHeader: vi.fn() }),
      { jsonrpc: '2.0', method: 'tools/list', id: 1 },
    );
  } finally {
    grant.revoke();
  }
  return { mcp, agent, tools: json.mock.calls[0]?.[0].result.tools as Advertised[] };
}
const outside: Agent = {
  userId: 1,
  name: 'MCP',
  access: 'full',
  rights: ['app-operations', 'server-commands', 'publish-themes'],
  port: 1,
};

it('routes disk questions and peer checks straight to a single answer view', async () => {
  const { tools } = await askOrbis();
  const tool = (name: string) => tools.find((one) => one.name === name);
  expect(tool('disk_use')?.description).toContain('show_view source storage');
  expect(tool('get_server')?.description).toContain('show_view source server');
  const input = tool('show_view')?.inputSchema.properties;
  expect(input?.source?.enum).toContain('storage');
  expect(input?.folder?.pattern).toBe('^/');
});

it('keeps the initial assistant catalogue compact and routes deferred tools through the same checks', async () => {
  const { mcp, agent, tools } = await askOrbis();
  expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThan(34000);
  for (const name of ['change_colours', 'clone_theme', 'check_theme', 'get_updates', 'restart_server', 'update_app']) {
    expect(tools.some((tool) => tool.name === name)).toBe(false);
    const discovery = await mcp.run('list_orbis_actions', { search: name }, agent);
    expect(JSON.parse(discovery.content[0]?.text ?? '')).toContainEqual(
      expect.objectContaining({ action: 'tool.' + name, bodySchema: expect.objectContaining({ type: 'object' }) }),
    );
  }
  const call = await mcp.run('run_orbis_action', { action: 'tool.restart_server', body: {} }, agent);
  expect(call.isError).toBe(true);
  expect(call.content[0]?.text).toContain('"plan" is required');
});

it('names only tools that the caller has', async () => {
  const { mcp, agent, tools } = await askOrbis();
  const reply = async (method: string) => (await mcp.handle({ jsonrpc: '2.0', id: 1, method }, outside)) as { result: Record<string, unknown> };
  const found = async (caller: Agent) =>
    JSON.parse((await mcp.run('list_orbis_actions', {}, caller)).content[0]?.text ?? '') as { action: string; description?: string }[];
  const retired = ['set_theme', 'get_current_theme', 'activate_theme', 'undo_look_change'];
  const every = new Set([
    ...retired,
    ...tools.map(({ name }) => name),
    ...Object.keys(agentTools),
    ...Object.keys(operationTools),
    ...Object.keys(actions),
  ]);
  const { instructions } = (await reply('initialize')).result;
  const listed = (await reply('tools/list')).result.tools as Advertised[];
  for (const [caller, own, more, guidance] of [
    ['Ask Orbis', tools, await found(agent), rules],
    ['MCP', listed, await found(outside), instructions],
  ] as const) {
    const has = new Set([...own.map(({ name }) => name), ...more.map(({ action }) => action.replace(/^tool\./, ''))]);
    expect(has.has('choose_look') && has.has('get_look') && has.has('change_colours'), caller).toBe(true);
    const text = JSON.stringify([guidance, own, more]);
    const named = new Set([...text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map(([name]) => name));
    expect(
      [...named].filter((name) => every.has(name) && !has.has(name)),
      caller,
    ).toEqual([]);
  }
});

it('offers each Settings path to Ask Orbis and validates writes from its advertised fields', async () => {
  const { mcp, agent, tools: advertised } = await askOrbis();
  const tools = new Map(advertised.map((tool) => [tool.name, tool.inputSchema.properties]));
  expect(advertised.length).toBeLessThan(85);
  for (const [name, definition] of Object.entries(agentTools)) {
    if (
      tools.has(name) ||
      definition.outside ||
      definition.right ||
      ['get_settings', 'change_settings', 'control_all_apps', 'update_all_apps'].includes(name)
    )
      continue;
    const result = await mcp.run('list_orbis_actions', { search: name }, agent);
    const listed = JSON.parse(result.content[0]?.text ?? '') as { action: string; bodySchema: { properties: Record<string, never> } }[];
    const found = listed.find((item) => item.action === 'tool.' + name);
    expect(found?.bodySchema, name).toBeDefined();
    if (found) tools.set(name, found.bodySchema.properties);
  }
  for (const tool of [
    'list_orbis_actions',
    'run_orbis_action',
    ...Object.keys({ ...desktopAndMemoryLane, ...themesAndColours, ...serverSettings }),
  ]) {
    if (Object.hasOwn(actions, tool)) {
      const result = await mcp.run('list_orbis_actions', { search: tool }, agent);
      expect(JSON.parse(result.content[0]?.text ?? ''), tool).toContainEqual(expect.objectContaining({ action: tool }));
    } else expect(tools.has(tool), tool).toBe(true);
  }
  expect(checkInput({ look: 'default' }, tools.get('choose_look') ?? {})).toEqual({ look: 'default' });
  const input = { port: 8080, sslPort: 8443, localDomain: 'home.lan', maxBackups: 15, eventsTimeout: 5, persistTraefikConfig: true };
  expect(serverChanges(checkInput(input, tools.get('set_server_settings') ?? {}), {})).toEqual(input);
  const external = await mcp.run('list_orbis_actions', { search: 'choose_look' }, { userId: 1, name: 'MCP', access: 'full', rights: [], port: 1 });
  expect(JSON.parse(external.content[0]?.text ?? '')).toContainEqual(
    expect.objectContaining({ action: 'tool.choose_look', bodySchema: expect.objectContaining({ type: 'object' }) }),
  );
});
