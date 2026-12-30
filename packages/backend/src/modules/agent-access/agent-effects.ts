import { schedules } from './update-schedules';
import { installPorts } from './app-ports';
import type { LookChange } from '@runtipi/common/schemas/look-change';
import { readDesk, sentDesk } from './desk';
import { CreateAppStoreBodyDto, UpdateAppStoreBodyDto } from '../marketplace/dto/marketplace.dto';
import { validate } from './tool-fields';
import { serverChanges } from './server-settings';
import { describeLook, lookEffects, type LookPlan } from './desktop-tools';
import { requireDrawn } from './full-tools';
import { memoryLaneEffects } from './memory-lane-tools';
import { actionEffects } from './orbis-actions';
import { REVIEW_ACCESS } from '../app-stores/umbrel-catalog';
import { revisionOf } from '@/common/revision';
import { isRecord } from '@/common/values';
import type { AgentApi } from './agent-api';
import { ToolError } from './agent-input';
import { hidesSetting, onlyPlace, hidePaths } from './agent-secrets';
import { hasAvailableUpdate } from '../app-lifecycle/app-lifecycle.service';
import {
  type AppField,
  type InstalledApp,
  type Target,
  appRepository,
  changedLink,
  changedSettings,
  customApp,
  findStore,
  readApp,
  readDockerApp,
  readLink,
  readSettings,
  requireKnownSettings,
} from './agent-tools';

type Input = Record<string, unknown>;
/** `drawn` is shown as a picture where pictures can be shown, and `names` say what the value counts. */
export type Effect = { label: string; value: string; drawn?: true; names?: string[] };
type Effects = (input: Input, api: AgentApi) => Promise<Effect[] | (LookPlan & { downtime?: boolean; seen?: string })> | Effect[];

const row = (label: string, value: unknown): Effect => ({ label, value: shown(value) });
export const shown = (value: unknown): string => {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (value === undefined || value === null || value === '') return 'Empty';
  if (Array.isArray(value)) return value.map(shown).join(', ');
  return isRecord(value) ? JSON.stringify(value, null, 2) : String(value);
};
const change = (label: string, from: unknown, to: unknown): Effect => {
  const [before, after] = [shown(from), shown(to)];
  return { label, value: before === after ? `${after}, as now` : `${before} → ${after}` };
};
const kept = (limit: unknown) => (Number(limit) ? `The last ${limit}, older ones are deleted` : 'All');
const switchedOff = 'No, this is switched off in the settings';
const moment = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

const installedApps = async (api: AgentApi) => ((await api.get('/apps/installed')) as { installed: InstalledApp[] }).installed;
const listed = (apps: InstalledApp[], words = ({ info }: InstalledApp) => `${info.name} (${info.urn})`) => {
  if (!apps.length) throw new ToolError('This would not change any app.');
  return apps.map(words).join('\n');
};
const waitingForUpdate = async (api: AgentApi) =>
  (await installedApps(api)).filter(({ app, metadata }) => app && hasAvailableUpdate({ app, metadata } as Parameters<typeof hasAvailableUpdate>[0]));
const withStatus = async ({ action }: Input, api: AgentApi) =>
  (await installedApps(api)).filter(({ app }) => app?.status === (action === 'start' ? 'stopped' : 'running'));
/** Orbis makes no backup before an update while that is switched off, whatever was asked for. */
const backsUpFirst = async (input: Input, api: AgentApi) => input.back_up !== false && (await readSettings(api)).backupBeforeAppUpdate !== false;
async function installed(input: Input, api: AgentApi) {
  const found = await readApp(api, input.app);
  if (!found.app) throw new ToolError('This app is not installed.');
  return { ...found, app: found.app };
}
const backupLimit = async ({ config }: Input, api: AgentApi) =>
  (isRecord(config) ? config.maxBackups : undefined) ?? (await readSettings(api)).maxBackups;

function fieldValue(field: AppField, form: Input) {
  const given = form[field.env_variable];
  const named = (one: unknown) => field.options?.find(({ value }) => value === one)?.label ?? one;
  if (given !== undefined && given !== null && given !== '') return named(given);
  if (field.type === 'random') return 'Made by Orbis';
  if (field.default !== undefined) return named(field.default);
  if (field.required) throw new ToolError(`"${field.env_variable}" (${field.label ?? field.env_variable}) is needed. Ask the user for it.`);
  return undefined;
}

/** Every setting an app ends up with, also those that nobody named. */
function appSettings(form: Input, urn: string, info: InstalledApp['info'], general: Input): (Effect & { field?: AppField })[] {
  const port = form.port ?? info.port;
  const [name, store] = urn.split(':');
  return [
    row('Port open on this network', form.openPort === false ? 'None' : (port ?? 'None')),
    row('Internet address', form.exposed ? form.domain : 'None'),
    row('Local address', form.exposedLocal ? `${form.localSubdomain || `${name}-${store}`}.${general.localDomain}` : 'None'),
    row('Orbis sign-in first', form.enableAuth === true),
    row('On the guest dashboard', form.isVisibleOnGuestDashboard === true),
    row('Backups that are kept', kept(form.maxBackups ?? general.maxBackups)),
    ...(info.form_fields ?? []).map((field) => ({ ...row(field.label || field.env_variable, fieldValue(field, form)), field })),
  ];
}

async function findBackup(input: Input, api: AgentApi) {
  for (let page = 1; ; page += 1) {
    const { data, lastPage } = (await api.get('/backups/:urn', { urn: input.app }, { page, pageSize: 100 })) as {
      data: { id: string; date: number }[];
      lastPage: number;
    };
    const found = data.find(({ id }) => id === input.backup);
    if (found) return [row('Backup', found.id), row('Made', moment(found.date))];
    if (page >= lastPage) throw new ToolError('This backup is no longer there. Read list_app_backups again.');
  }
}

type Automatic = { settings: { orbis: { enabled: boolean }; apps?: { enabled: boolean }; schedule: { time: string } } };
type AppAutomatic = {
  rule: { mode: 'disabled' | 'global' | 'custom'; time?: string };
  shared: { time: string };
  available: boolean;
  reason?: string;
};

const settingLabels: Record<string, string> = {
  timeZone: 'Time zone',
  guestDashboard: 'Dashboard for visitors who are not signed in',
  backupBeforeAppUpdate: 'Backup before app updates',
  backupBeforeOrbisUpdate: 'Backup before Orbis updates',
  maxBackups: 'Backups that are kept for each app',
  eventsTimeout: 'Minutes an app task may take',
  advancedSettings: 'Advanced app options',
};

/** All that a change would really do, read from this server and never from the words of an AI. Without it there is no suggestion. */
export const agentEffects: Record<string, Effects> = {
  run_orbis_action: actionEffects,
  set_server_settings: async (input, api) => {
    const current = await readSettings(api);
    const changes = Object.entries(serverChanges(input, current)).filter(([key, value]) => value !== current[key]);
    if (!changes.length) throw new ToolError('Nothing changed because these settings are already saved.');
    return changes.map(([key, value]) =>
      change(settingLabels[key] ?? key, typeof current[key] === 'string' ? hidePaths(current[key]) : current[key], value),
    );
  },
  save_desktop_preferences: async (input, api) => {
    const desk = await readDesk(api);
    const { next, note } = await sentDesk(api, desk, input);
    return describeLook(api, desk, next, note);
  },
  set_widget_layout: (input) => {
    requireDrawn(input.place);
    return [row('Placement', input.place), row('New layout', input.layout)];
  },
  ...lookEffects,
  ...memoryLaneEffects,
  install_app: async (input, api) => {
    const [{ app, info, metadata }, general] = await Promise.all([readApp(api, input.app), readSettings(api)]);
    if (app && app.status !== 'missing') throw new ToolError('This app is already installed.');
    if (input.repository !== appRepository({ app, info, metadata })) throw new ToolError('Read get_app again and pass on the repository it names.');
    const form = requireKnownSettings(input.settings, info);
    if (form.exposed && !form.domain) throw new ToolError('An internet address needs a domain.');
    const review = await installPorts(api, input.app, form, String(info.name));
    const effects = [
      row('App', input.app),
      row('Version', info.version),
      ...review.rows,
      ...appSettings(review.settings, String(input.app), info, general).map(({ label, value, field }) => ({
        label,
        value: field && hidesSetting(field) && value !== 'Made by Orbis' ? '[hidden]' : value,
      })),
    ];
    return review.previous ? { effects, seen: review.previous } : effects;
  },
  control_app: async (input, api) => {
    await installed(input, api);
    return [row('App', input.app)];
  },
  update_app: async (input, api) => {
    const { app, info, metadata } = await installed(input, api);
    if (!(Number(metadata.latestVersion) > Number(app.version))) throw new ToolError('This app has no update.');
    const review: Effect[] = [];
    if (info.catalog_format === 'umbrel') {
      const diff = await api.get('/apps/:urn/compose-diff', { urn: input.app });
      if (isRecord(diff) && diff.accessReview) {
        const access = diff.accessReview;
        if (!isRecord(access) || !input.accessConfirmation || access.confirmation !== input.accessConfirmation || !Array.isArray(access.items))
          throw new ToolError(`${REVIEW_ACCESS} Or read compose_changes and provide accessConfirmation after review.`);
        for (const item of access.items) review.push(row('New access', item));
      }
    }
    const backup = await backsUpFirst(input, api);
    return [
      row('App', input.app),
      ...review,
      change('Version', info.version, metadata.latestDockerVersion ?? 'latest'),
      row('Backup first', backup || input.back_up === false ? backup : switchedOff),
      ...(backup ? [row('Backups that are kept', kept(await backupLimit(app, api)))] : []),
    ];
  },
  update_all_apps: async (input, api) => {
    const [waiting, backup] = await Promise.all([waitingForUpdate(api), backsUpFirst(input, api)]);
    const versions = ({ info, metadata }: InstalledApp) =>
      `${info.name} (${info.urn}): ${info.version} → ${metadata.latestDockerVersion ?? metadata.latestVersion}`;
    return [
      row('Apps', listed(waiting, versions)),
      row('Backup first', backup || switchedOff),
      ...(backup ? [row('Backups that are kept', 'As set for each app, older ones are deleted')] : []),
    ];
  },
  change_app_settings: async (input, api) => {
    const [{ info, saved, next }, general] = await Promise.all([changedSettings(input, api), readSettings(api)]);
    if (['port', 'openPort', 'domain', 'exposed', 'localSubdomain', 'exposedLocal'].some((key) => next[key] !== saved[key])) {
      for (const { app, info } of await installedApps(api)) {
        if (!app || info.urn === input.app) continue;
        if (next.openPort && next.port && app.openPort && app.port === next.port)
          throw new ToolError(`This port is in use by ${info.urn}. Choose another port.`);
        if (next.exposed && next.domain && app.exposed && app.domain === next.domain)
          throw new ToolError(`This domain is in use by ${info.urn}. Choose another domain.`);
        if (next.exposedLocal && next.localSubdomain && app.exposedLocal && app.localSubdomain === next.localSubdomain)
          throw new ToolError(`This local name is in use by ${info.urn}. Choose another local name.`);
      }
    }
    const [before, after] = [saved, next].map((form) => appSettings(form, String(input.app), info, general));
    const changed = (after ?? []).flatMap(({ label, value, field }, index) => {
      const same = field ? shown(saved[field.env_variable]) === shown(next[field.env_variable]) : before?.[index]?.value === value;
      if (same) return [];
      return [
        {
          label,
          value: `${field && hidesSetting(field) ? 'Hidden' : before?.[index]?.value} → ${field && hidesSetting(field) ? '[hidden]' : value}`,
        },
      ];
    });
    if (!changed.length) throw new ToolError('Nothing changed because these settings are already saved.');
    return [row('App', input.app), ...changed, row('Everything else', 'Stays as it is'), row('Used', 'After the next restart of the app')];
  },
  control_all_apps: async (input, api) => [row('Apps', listed(await withStatus(input, api)))],
  cancel_task: async (input, api) => {
    const { tasks } = (await api.get('/tasks')) as { tasks: { id: string; appUrn: string; action: string; finishedAt: string | null }[] };
    const task = tasks.find(({ id, appUrn }) => id === input.task && appUrn === input.app);
    if (!task || task.finishedAt) throw new ToolError('This task is already over.');
    return [row('App', input.app), row('Task', task.action.replaceAll('_', ' '))];
  },
  skip_app_update: async (input, api) => {
    const { metadata } = await installed(input, api);
    const version = metadata.latestDockerVersion ?? metadata.latestVersion;
    return [
      row('App', input.app),
      row('Version', version),
      row('This version', input.skip === false ? 'Is offered again' : 'Is not offered any more'),
      row('Later versions', 'Are offered'),
    ];
  },
  set_app_automatic_updates: async (input, api) => {
    if ((input.mode === 'own time') !== (input.time !== undefined)) throw new ToolError('Give a time only together with the mode "own time".');
    const [found, { settings }] = (await Promise.all([
      api.get('/host-updates/automatic/apps/:urn', { urn: input.app }),
      api.get('/host-updates/automatic'),
    ])) as [AppAutomatic, Automatic];
    if (!found.available) throw new ToolError(found.reason ?? 'This app cannot update by itself.');
    const shared = settings.apps?.enabled
      ? `Daily at ${found.shared.time}, the shared time`
      : `Off, until automatic app updates are switched on. Then daily at ${found.shared.time}`;
    const words = (mode: string, time?: unknown) => (mode === 'disabled' ? 'Off' : mode === 'custom' ? `Daily at ${time}` : shared);
    const next = { 'shared time': 'global', 'own time': 'custom', off: 'disabled' }[String(input.mode)] ?? '';
    return [row('App', input.app), change('Updates by itself', words(found.rule.mode, found.rule.time), words(next, input.time))];
  },
  change_settings: async (input, api) => {
    if (!Object.keys(input).length) throw new ToolError('Name at least one setting to change.');
    const saved = await readSettings(api);
    return Object.entries(serverChanges(input, saved)).map(([name, value]) => {
      const words = (one: unknown) => (name === 'maxBackups' ? kept(one) : one);
      return change(settingLabels[name] ?? name, words(saved[name]), words(value));
    });
  },
  test_drive: async (input, api) => {
    const sample = (await api.get('/system/drives')) as { drives?: { id: string; device: string; model: string }[] };
    const drive = sample.drives?.find(({ id }) => id === input.drive);
    if (!drive) throw new ToolError('This drive is no longer there. Read get_server with drives again.');
    const test = { short: 'Start a short one', extended: 'Start a long one, which can take hours', abort: 'Stop the current one' };
    return [
      row('Drive', `${drive.model} (${drive.device})`),
      row('Self-test', test[input.test as keyof typeof test]),
      row('Data on it', 'Is not touched'),
    ];
  },
  back_up_app: async (input, api) => {
    const { app } = await installed(input, api);
    const downtime = app.status !== 'stopped';
    return {
      downtime,
      effects: [
        row('App', input.app),
        row('While it runs', downtime ? 'The app stops for the backup' : 'The app is already stopped'),
        row('Backups that are kept', kept(await backupLimit(app, api))),
      ],
    };
  },
  refresh_app_stores: () => [row('Installed apps', 'Stay as they are')],
  control_docker_app: async (input, api) => [
    row(
      'Containers',
      (await readDockerApp(api, input.id)).containers.map(({ name }) => name),
    ),
  ],
  save_link: async (input, api) => {
    const { saved, next } = await changedLink(input, api);
    const rows = [
      ['Title', saved?.title, next.title],
      ['Address', saved?.url, next.url],
      ['Description', saved?.description, next.description],
      ['Picture', saved?.iconUrl, next.iconUrl],
      ['On the guest dashboard', saved?.isVisibleOnGuestDashboard === true, next.isVisibleOnGuestDashboard],
    ] as const;
    if (!saved) return rows.map(([label, , value]) => row(label, label === 'On the guest dashboard' ? value === true : value));
    const changed = rows.filter(([, before, after]) => after !== undefined && shown(before) !== shown(after));
    if (!changed.length) throw new ToolError('Nothing changed because this link already has these values.');
    const saw = (label: string, before: unknown) => (label === 'Address' || label === 'Picture' ? onlyPlace(before) : before);
    return [...changed.map(([label, before, after]) => change(label, saw(label, before), after)), row('Everything else', 'Stays as it is')];
  },
  remove_link: async (input, api) => {
    const { title, url } = await readLink(input.id, api);
    return [row('Title', title), row('Address', onlyPlace(url))];
  },
  set_automatic_updates: async (input, api) => {
    const { state } = await schedules(input, api);
    const rows = [
      ['Orbis updates by itself', state.orbis, input.orbis],
      ['Orbis update mode', state.orbis_mode, input.orbis_mode],
      ['Daily time for Orbis', state.orbis_time, input.orbis_time],
      ['Apps update by themselves', state.apps, input.apps],
      ['Daily time for apps', state.time, input.time],
      ['System packages update by themselves', state.system, input.system],
      ['Daily time for system packages', state.system_time, input.system_time],
    ] as const;
    const changed = rows.filter(([, now, next]) => next !== undefined && next !== now);
    if (!changed.length) throw new ToolError('Nothing changed because this schedule is already saved.');
    return [...changed.map(([label, now, next]) => change(label, now, next)), row('Everything else', 'Stays as it is')];
  },
  save_widget_draft: ({ files }) => [
    row('Files', Object.keys(isRecord(files) ? files : {})),
    row('Your draft', 'Is replaced and cannot be brought back'),
    row('Widget in use', 'Stays until you approve the new draft'),
  ],
  check_system_updates: () => [row('Installed packages', 'Stay as they are')],
  set_app_overrides: async (input, api) => {
    const saved = (await api.get('/user-config/:urn', { urn: input.app })) as { isEnabled: boolean };
    if ([input.compose, input.env, input.enabled].every((one) => one === undefined)) throw new ToolError('Give compose, env or enabled.');
    const text = (value: unknown) => (value === undefined ? 'Stay as they are' : value === '' ? 'Are removed' : value);
    return [
      row('App', input.app),
      change('In use', saved.isEnabled, input.enabled ?? saved.isEnabled),
      row('Compose changes', text(input.compose)),
      row('Environment changes', text(input.env)),
      row('Used', 'After the next restart of the app'),
    ];
  },
  create_custom_app: (input) => {
    customApp(input);
    return [row('Name', input.name), row('Compose file', input.compose), row('Starts', 'Only after you install it')];
  },
  uninstall_app: async (input, api) => {
    await installed(input, api);
    return [
      row('App', input.app),
      row('App data', 'Is deleted'),
      row('Settings', 'Are deleted'),
      row('Backups', input.remove_backups === true ? 'Are deleted' : 'Stay'),
    ];
  },
  reset_app: async (input, api) => {
    await installed(input, api);
    return [row('App', input.app), row('App data', 'Is deleted'), row('Settings', 'Stay'), row('Backups', 'Stay'), row('Backup first', false)];
  },
  restore_app_backup: async (input, api) => {
    await installed(input, api);
    return [row('App', input.app), ...(await findBackup(input, api)), row('Current app data', 'Is replaced'), row('Backup first', false)];
  },
  delete_app_backup: async (input, api) => [row('App', input.app), ...(await findBackup(input, api)), row('App data', 'Stays')],
  add_app_store: (input) => {
    validate(CreateAppStoreBodyDto.schema, input, 'Supply the store name and Git URL.');
    if (typeof input.url !== 'string' || hidePaths(input.url) !== input.url) throw new ToolError('Choose a Git address without private credentials.');
    return [row('Name', input.name), row('Address', input.url), row('Its apps', 'Can be installed on this server')];
  },
  change_app_store: async (input, api) => {
    validate(UpdateAppStoreBodyDto.schema, input, 'Supply name or enabled.');
    if (typeof input.name === 'string' && !input.name.trim()) throw new ToolError('Choose a non-empty store name.');
    const store = await findStore(input.store, api);
    if (input.name === undefined && input.enabled === undefined) throw new ToolError('Give a new name, or enabled.');
    if ((input.name ?? store.name) === store.name && (input.enabled ?? store.enabled) === store.enabled)
      throw new ToolError('Nothing changed because this store already has these settings.');
    return [
      row('Address', hidePaths(store.url)),
      change('Name', store.name, input.name ?? store.name),
      change('Switched on', store.enabled, input.enabled ?? store.enabled),
    ];
  },
  remove_app_store: async (input, api) => {
    const store = await findStore(input.store, api);
    return [row('Name', store.name), row('Address', hidePaths(store.url))];
  },
  remove_docker_app: () => [],
  install_system_updates: () => [row('Installed', 'Right after you confirm')],
  restart_server: () => [row('This server', 'Everything on it stops for a few minutes')],
  install_orbis_update: async (_, api) => [
    row('Orbis', 'Is away for a few minutes'),
    row('Apps', (await readSettings(api)).backupBeforeOrbisUpdate === true ? 'Each stops briefly for a Memory Lane backup first' : 'Keep running'),
  ],
};

const targetOf = ({ app, info, metadata }: InstalledApp, performBackup?: boolean): Target[] =>
  app
    ? [
        {
          app: String(info.urn),
          id: Number(app.id),
          createdAt: Number(app.createdAt),
          ...(performBackup === undefined ? {} : { version: Number(app.version), latestVersion: Number(metadata.latestVersion), performBackup }),
        },
      ]
    : [];

/** Names look the same after an app was installed again, so a decision also holds on to the installation itself. */
async function targetsOf(tool: string, input: Input, api: AgentApi): Promise<Target[]> {
  const backup = tool === 'update_app' || tool === 'update_all_apps' ? await backsUpFirst(input, api) : undefined;
  if (tool === 'update_all_apps') return (await waitingForUpdate(api)).flatMap((one) => targetOf(one, backup));
  if (tool === 'control_all_apps') return (await withStatus(input, api)).flatMap((one) => targetOf(one));
  return input.app === undefined ? [] : targetOf(await readApp(api, input.app), backup);
}

/** The version of what a change starts from. A card hides some values and leaves out all that stays, so its rows alone do not tell when those change. */
async function seenBy(tool: string, input: Input, api: AgentApi): Promise<unknown> {
  switch (tool) {
    case 'change_app_settings':
      return (await changedSettings(input, api)).revision;
    case 'set_app_overrides':
      return ((await api.get('/user-config/:urn', { urn: input.app })) as Input).revision;
    case 'control_docker_app':
      return (await readDockerApp(api, input.id)).powerKey;
    case 'save_link':
    case 'remove_link':
      return input.id === undefined ? undefined : revisionOf(await readLink(input.id, api));
    default:
      return undefined;
  }
}

/** What a person decides about: everything they see, and what exactly it is about. */
export type Plan = {
  newLook?: string;
  mainPort?: number;
  downtime?: boolean;
  effects: Effect[];
  targets: Target[];
  seen?: string;
  look?: LookChange;
};

export async function planOf(tool: string, input: Input, api: AgentApi): Promise<Plan> {
  const describe = agentEffects[tool];
  if (!describe) throw new ToolError('Orbis cannot show what this would do, so it cannot be suggested.');
  const [described, targets, initial] = await Promise.all([describe(input, api), targetsOf(tool, input, api), seenBy(tool, input, api)]);
  const { seen = initial, ...plan } = Array.isArray(described) ? { effects: described, seen: undefined } : described;
  return { ...plan, targets, ...(typeof seen === 'string' && { seen }) };
}
