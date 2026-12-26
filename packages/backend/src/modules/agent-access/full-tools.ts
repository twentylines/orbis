import { HIDDEN } from './agent-secrets';

import { isRecord } from '@/common/values';
import { withoutDecided } from '@runtipi/common/schemas/theme/decides';
import { drawnPlaces, placeSizes, widgetPlaces } from '@runtipi/common/schemas/widgets';
import { apiPath } from './agent-api';
import { ToolError, type ToolInput } from './agent-input';
import type { Tool } from './agent-tools';
import { type ChangedValue, changedValues } from '../desktop-preferences/look-changes.service';
import { changeable, decidedParts, desktop, desktopChanges, withChanges } from './desktop-changes';

type ExternalTool = Omit<Tool, 'access'>;
const id = { type: 'string', maxLength: 60, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' } as const;
const digest = { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Exact digest from the draft review' } as const;
const revision = { type: 'string', pattern: '^[a-f0-9]{32}$' } as const;

function power(action: 'suspend' | 'restart' | 'shutdown' | 'poweroff', title: string, effect: string, resume: string): ExternalTool {
  const warning = `${effect} MCP will disconnect. ${resume}`;
  return {
    title,
    description: `${warning} Explain this to the user and wait for their confirmation before calling. A receipt means accepted, not completed.`,
    input: { confirmation: { type: 'string', enum: [title], description: 'Send only after the user confirms.' } },
    required: ['confirmation'],
    destructive: true,
    run: async (_input, { api }) => {
      const receipt = await api.post('/host-updates/orbis/power', {}, { action });
      if (!isRecord(receipt) || receipt.state !== 'accepted' || receipt.action !== action)
        throw new ToolError('Power request unconfirmed. Check Orbis before retrying.');
      return { state: 'accepted', action, warning };
    },
  };
}

function remove(title: string, route: string): ExternalTool {
  return {
    title,
    description: `${title} by id after confirming with the user.`,
    input: { id },
    required: ['id'],
    destructive: true,
    run: (input, { api }) => api.remove(route, input),
  };
}

const settings: ToolInput = {
  advancedSettings: { type: 'boolean' },
  allowAutoThemes: { type: 'boolean' },
  backupBeforeAppUpdate: { type: 'boolean' },
  eventsTimeout: { type: 'integer', minimum: 1, maximum: 120 },
  guestDashboard: { type: 'boolean' },
  logLevel: { type: 'string' },
  maxBackups: { type: 'integer', maximum: 100 },
  timeZone: { type: 'string' },
  themeColor: { type: 'string' },
  themeBase: { type: 'string' },
  port: { type: 'integer', minimum: 1, maximum: 65535 },
  sslPort: { type: 'integer', minimum: 1, maximum: 65535 },
  listenIp: { type: 'string' },
  internalIp: { type: 'string' },
  domain: { type: 'string' },
  localDomain: { type: 'string' },
  dnsIp: { type: 'string' },
  trustedProxyIps: { type: 'string', maxLength: 2048 },
};

export function requireDrawn(place: unknown) {
  if (!drawnPlaces.some((one) => one === place))
    throw new ToolError(`This version of Orbis shows no widgets there, only on ${drawnPlaces.join(' and ')}. Offer change_home instead.`);
}

const tools: Record<string, ExternalTool> = {
  get_server_settings: {
    prepares: true,
    title: 'Read Orbis settings',
    description: 'General settings, addresses and network options that can be changed using set_server_settings.',
    run: async (_input, { api }) => {
      const result = await api.call('GET', '/api/app-context', undefined, { 'x-orbis-context': 'desktop' });
      if (!isRecord(result) || !isRecord(result.userSettings)) throw new ToolError('Orbis settings are unavailable.');
      return Object.fromEntries(Object.entries(result.userSettings).filter(([key]) => Object.hasOwn(settings, key)));
    },
  },
  set_server_settings: {
    title: 'Change Orbis settings',
    description:
      'Send only changed values from get_server_settings. Network changes can disconnect MCP or change who can reach Orbis. Confirm the new address and recovery plan first. Follow networkChange with network_change.',
    input: settings,
    destructive: true,
    run: (input, { api }) => {
      if (!Object.keys(input).length || Object.values(input).includes(HIDDEN)) throw new ToolError('Choose settings with real values.');
      return api.patch('/user-settings', {}, input);
    },
  },
  get_desktop_preferences: {
    prepares: true,
    title: 'Read desktop preferences',
    description:
      'Read the account desktop, workspace, toolbar, wallpaper and launch preferences before editing them. `fields` names every preference that can be saved and its values, also how each app opens and where its window is. Settings that the current theme decides itself are left out.',
    run: async (_input, { api }) => {
      const { preferences, revision } = await desktop(api);
      const { parts } = await decidedParts(api);
      return { preferences: withoutDecided(preferences, parts), revision, fields: withoutDecided(changeable, parts) };
    },
  },
  save_desktop_preferences: {
    title: 'Save desktop preferences',
    description:
      'Send the revision from get_desktop_preferences and only what changes, nested as `fields` describes it. The rest stays as it is. Lists replace the saved list. For own colours of backgrounds, surfaces, text or borders make a theme instead, starting with get_theme_guide.',
    input: { revision, preferences: { type: 'object' } },
    required: ['revision', 'preferences'],
    destructive: true,
    run: async (input, { api }) => {
      const [{ preferences, generation, revision }, { parts }] = await Promise.all([desktop(api), decidedParts(api)]);
      if (revision !== input.revision) throw new ToolError('The desktop changed. Read get_desktop_preferences again and send its new revision.');
      if (JSON.stringify(input.preferences).includes(HIDDEN)) throw new ToolError('Do not send hidden values back to Orbis.');
      const sent = input.preferences as Record<string, unknown>;
      const next = desktopChanges(sent, preferences, parts);
      const selection = isRecord(preferences.appearance) ? preferences.appearance.wallpaperUnsplash : null;
      await api.call('PUT', '/api/desktop-preferences', next, {
        'x-orbis-reset-generation': String(generation),
        'x-orbis-unsplash-selection': String(selection ?? 'none'),
      });
      const paths = (values: ChangedValue[]) => values.map(({ path }) => path.join('.')).join(', ');
      const ignored = paths(changedValues(withChanges(sent, preferences), next));
      const now = await desktop(api).catch(() => undefined);
      const missing = now && paths(changedValues(next, now.preferences).filter(({ before }) => before !== undefined));
      return {
        verified: missing === '',
        now: now && Object.fromEntries(changedValues(preferences, now.preferences).map(({ path, after }) => [path.join('.'), after ?? null])),
        ...(missing !== '' && {
          message: `Orbis does not show the new values of ${missing || 'this'}. Read get_desktop_preferences again before you say it is done.`,
        }),
        ...(ignored && { ignored: `${ignored}: the current theme decides this. Choose another look with set_theme first.` }),
        undo: 'undo_look_change puts it back.',
      };
    },
  },
  suspend_orbis: power(
    'suspend',
    'Suspend Orbis',
    'Suspends the dashboard and frees memory. Apps keep running.',
    'Open Orbis in a browser or run orbis on the server to wake it, then reconnect.',
  ),
  restart_orbis: power(
    'restart',
    'Restart Orbis',
    'Restarts the dashboard and repairs stopped Orbis services. Apps and the server stay up.',
    'Reconnect when the dashboard is back.',
  ),
  shutdown_orbis: power(
    'shutdown',
    'Shut down Orbis',
    'Stops Orbis, including the proxy and Sentinel. Apps keep running but Orbis addresses stop working.',
    'Run orbis on the server to start it, then reconnect.',
  ),
  shutdown_server: power(
    'poweroff',
    'Shut down the server',
    'Powers off the whole machine and stops all apps.',
    'You need a separate way to turn the server back on before reconnecting.',
  ),
  search_theme_store: {
    title: 'Search the theme store',
    description: 'Find themes to install locally.',
    input: { search: { type: 'string', maxLength: 120 }, category: { type: 'string', maxLength: 60 } },
    run: ({ search, category }, { api }) =>
      api.get('/themes/catalogue', {}, { search: search as string | undefined, category: category as string | undefined }),
  },
  review_store_theme: {
    title: 'Review a theme from the store',
    description: 'Review the publisher, contents, compatibility and newest version before installing.',
    input: { id },
    required: ['id'],
    run: (input, { api }) => api.get('/themes/catalogue/:id', input),
  },
  install_store_theme: {
    title: 'Install a theme from the store',
    description: 'Install exactly newest.version and newest.sha256 from review_store_theme after user confirmation. Use set_theme to select it.',
    input: { id, version: { type: 'string', maxLength: 80 }, sha256: { ...digest, description: 'newest.sha256 from review_store_theme' } },
    required: ['id', 'version', 'sha256'],
    destructive: true,
    run: ({ id, ...body }, { api }) => api.post('/themes/catalogue/:id', { id }, body),
  },
  review_theme_draft: {
    title: 'Review a theme draft',
    description: 'Check a saved theme before installing. Returns the draft digest, validation and any installed version it would replace.',
    input: { id },
    required: ['id'],
    run: (input, { api }) => api.get('/themes/drafts/:id', input),
  },
  install_theme: {
    title: 'Install a local theme',
    description:
      'Install the version from review_theme_draft after user approval. To replace a theme include its installed digest. Use set_theme to apply it. This does not publish anything.',
    input: { id, digest, replace: { ...digest, description: 'installed.digest from review_theme_draft' } },
    required: ['id', 'digest'],
    destructive: true,
    run: ({ id, ...body }, { api }) => api.post('/themes/drafts/:id/approve', { id }, body),
  },
  get_current_theme: {
    title: 'Read the current theme',
    description: 'Show the theme, mode and colour scheme of your account. The sign-in page of its browsers looks the same.',
    run: (_input, { api }) => api.get('/themes/mine'),
  },
  set_theme: {
    title: 'Choose an installed theme',
    description:
      'Set the complete theme choice of your account. Use an installed id, or an empty string for the original Orbis look. scheme is a colour scheme of the theme; leave it out for the standard colours.',
    input: {
      theme: { type: 'string', maxLength: 60 },
      mode: { type: 'string', enum: ['light', 'dark', 'system'] },
      scheme: { type: 'string', maxLength: 60 },
    },
    required: ['theme'],
    run: ({ theme, ...rest }, { api }) => api.put('/themes/mine', {}, { theme: theme || null, ...rest }),
  },
  remove_theme: remove('Remove an installed theme', '/themes/:id'),
  discard_theme_draft: remove('Discard an AI theme draft', '/themes/drafts/:id'),
  review_widget_draft: {
    title: 'Review a widget draft',
    description: 'Check a saved widget. Show the user its data source, address, requested access and any change before installation.',
    input: { id },
    required: ['id'],
    run: async (input, { api }) => {
      const review = await api.get('/widgets/drafts/:id', input);
      if (!isRecord(review)) throw new ToolError('Could not read the widget review.');
      const { digest, source, ok, messages, from } = review;
      return { digest, source, ok, messages, from };
    },
  },
  install_widget: {
    title: 'Install a widget',
    description:
      'Approve the version and source from review_widget_draft after user confirmation. Use the app or place required by its source. Place it with set_widget_layout.',
    input: {
      id,
      digest,
      app: { type: 'string', maxLength: 200 },
      place: { type: 'string', maxLength: 200 },
      secret: {
        type: 'string',
        maxLength: 2000,
        description: 'Only a new credential provided for this source. Omit to retain a matching credential.',
      },
    },
    required: ['id', 'digest'],
    destructive: true,
    run: ({ id, ...body }, { api }) => api.post('/widgets/drafts/:id/approve', { id }, body),
  },
  remove_widget: remove('Remove an installed custom widget', '/widgets/own/:id'),
  discard_widget_draft: remove('Discard a widget draft', '/widgets/drafts/:id'),
  get_widget_layout: {
    prepares: true,
    title: 'Read widget layouts',
    description:
      'Raw layouts with keys and revisions of every placement. For Home use get_home and change_home instead, they are simpler. drawn names the placements that this version shows.',
    run: async (_input, { api }) => {
      const result = await api.get('/widgets/places');
      return isRecord(result) ? { ...result, placeSizes, drawn: drawnPlaces } : result;
    },
  },
  set_widget_layout: {
    title: 'Save one widget layout',
    description:
      'Prefer change_home. Replaces one whole placement using revisions[place] from get_widget_layout. Preserve existing items unless asked to remove them. Each widget has a unique key (8 to 32 lowercase letters or digits), widget id and size from placeSizes.',
    input: {
      place: { type: 'string', enum: widgetPlaces },
      revision,
      layout: { type: 'object', description: '{widgets: [{key,widget,size}], order?: string[]}. An empty widgets list clears the placement.' },
    },
    required: ['place', 'revision', 'layout'],
    destructive: true,
    run: async (input, { api }) => {
      requireDrawn(input.place);
      return api.call('PUT', apiPath('/widgets/places/:place', input), input.layout, { 'if-match': String(input.revision) });
    },
  },
};

export const localSettings = new Set([
  'get_server_settings',
  'set_server_settings',
  'get_desktop_preferences',
  'save_desktop_preferences',
  'get_widget_layout',
  'set_widget_layout',
  'get_desktop',
  'get_home',
  'change_windows',
  'change_home',
  'change_bars',
  'set_wallpaper',
  'change_desktop_icons',
  'undo_look_change',
]);
export const fullTools: Record<string, Tool> = Object.fromEntries(
  Object.entries(tools).map(([name, tool]) => [name, { ...tool, access: 'full' as const, outside: !localSettings.has(name) }]),
);
