import type { AssistantMessage } from '@runtipi/common/schemas/assistant';
import type { AnswerData, AnswerKind, AnswerLevel, AppRow, BarRow, ChangeRow, FactRow, SpecRow } from '@runtipi/common/schemas/theme/answer-kinds';
import { daysOf } from '@runtipi/common/schemas/theme/answer-format';
import { answerSource } from '@runtipi/common/schemas/theme/answer-kinds';
import type { AnswerViewSource } from '@runtipi/common/schemas/theme/answer-view';
import { isRecord } from '@/common/values';
import type { AgentApi } from '../agent-access/agent-api';
import { hardware, hardwareOf, homeUsage } from '../agent-access/server-hardware';
import { serverNetwork } from '../agent-access/addresses';
import { ToolError } from '../agent-access/agent-input';
import { agentTools } from '../agent-access/agent-tools';
import { mainMount, storageView } from './assistant-storage';

type Input = Record<string, unknown>;
type Filled = { title: string; source: AnswerViewSource };
/** A paired server as it answered just now. `read` is its get_server and missing while it is away. */
export type Peer = { name: string; url: string; latency?: number; read?: unknown };
type Wanted = {
  app?: string;
  api: AgentApi;
  message?: AssistantMessage;
  remoteView?: (args: Input) => Promise<unknown>;
  /** The app list of a paired server, for one that is too old to fill a view. */
  remoteApps?: (args: Input) => Promise<unknown>;
  place?: string;
  target?: string;
  folder?: string;
  storage?: string;
  remoteDisk?: (args: Input) => Promise<unknown>;
  peer?: () => Promise<Peer>;
};
type Source = { title: string; kind: AnswerKind; only?: 'running'; read: (wanted: Wanted) => Promise<AnswerViewSource & { title?: string }> };

const shownRows = 6;
const recordsOf = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
const amount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
const words = (value: unknown) => (typeof value === 'string' ? value : '');
const readTool = async (name: 'list_apps' | 'get_updates' | 'disk_use', input: Input, api: AgentApi) => {
  const value = await agentTools[name]?.run(input, { api, logs: async () => ({ text: '', truncated: false }), wait: async () => undefined });
  return value;
};
const appsOf = async ({ app, api, remoteApps }: Wanted) => {
  const query = app ? { search: app } : {};
  const apps: Input[] = [];
  for (;;) {
    const input = { ...query, ...(apps.length && { cursor: apps.length }) };
    const value = await (remoteApps ? remoteApps(input) : readTool('list_apps', input, api));
    const page = recordsOf(isRecord(value) ? value.apps : value);
    apps.push(...page);
    if (apps.length > 100 || (isRecord(value) && (value.partial || Number(value.total) > 100)))
      throw new ToolError('The app list is incomplete. Use list_apps to check the remaining apps.');
    if (!page.length || !isRecord(value) || !value.next || value.next !== apps.length) return app ? apps.filter((one) => one.app === app) : apps;
  }
};

/** Largest first, with everything small in one last row, so that the rows add up to all of it. */
export function ranked(rows: Omit<BarRow, 'share'>[]): BarRow[] {
  const sorted = rows.filter(({ value }) => value > 0).sort((one, other) => other.value - one.value);
  const [shown, rest] = sorted.length > shownRows + 1 ? [sorted.slice(0, shownRows), sorted.slice(shownRows)] : [sorted, []];
  const full = Math.max(...sorted.map(({ value }) => value), 0) || 1;
  const others = rest.reduce((sum, { value }) => sum + value, 0);
  return [
    ...shown.map((row) => ({ ...row, share: (row.value / full) * 100 })),
    ...(rest.length ? [{ title: `${rest.length} others`, value: others, share: Math.min(100, (others / full) * 100) }] : []),
  ];
}

async function byApp({ api }: Wanted, measure: (container: Input) => number, type: string, detail: string) {
  const [telemetry, installed] = await Promise.all([api.get('/system/containers'), api.get('/apps/installed')]);
  if (!isRecord(telemetry) || telemetry.available !== true)
    throw new ToolError('Docker does not report its containers right now. Try again in a minute.');
  const names = new Map(
    recordsOf(isRecord(installed) ? installed.installed : []).flatMap(({ info }) => (isRecord(info) ? [[info.urn, words(info.name)]] : [])),
  );
  const totals = new Map<string, Omit<BarRow, 'share'>>();
  for (const container of recordsOf(telemetry.containers)) {
    const urn = words(container.appUrn);
    const title = names.get(urn) || words(container.displayName) || words(container.name);
    const known = totals.get(urn || title) ?? { title, ...(urn && { icon: urn }), value: 0 };
    totals.set(urn || title, { ...known, value: known.value + measure(container) });
  }
  return answerSource('bars', { detail, rows: ranked([...totals.values()]) }, { 'rows.value': type });
}

function appRow(app: Input, unhealthy: ReadonlySet<unknown>): AppRow {
  const task = isRecord(app.lastTask) ? app.lastTask : {};
  const row = { title: words(app.name), icon: words(app.app) };
  if (app.status === 'running')
    return unhealthy.has(app.app)
      ? { ...row, level: 'warning', state: 'Not answering', line: 'It runs, but its own check fails.', action: 'logs' }
      : { ...row, level: 'success', state: 'Running' };
  if (app.status !== 'stopped') return { ...row, level: 'warning', state: words(app.status).replace(/^./, (letter) => letter.toUpperCase()) };
  if (task.action === 'stop' && task.status === 'succeeded')
    return { ...row, level: 'success', state: 'Off', line: 'Turned off on purpose', action: 'start' };
  return {
    ...row,
    level: 'error',
    state: 'Stopped',
    line: words(task.error).split('\n')[0]?.slice(0, 160) || 'The reason is unknown',
    action: 'start',
  };
}

const unhealthyApps = async ({ api, remoteApps }: Wanted) => {
  const telemetry = remoteApps ? null : await api.get('/system/containers').catch(() => null);
  return new Set(
    recordsOf(isRecord(telemetry) ? telemetry.containers : []).flatMap(({ health, appUrn }) => (health === 'unhealthy' ? [appUrn] : [])),
  );
};
async function runningApps(wanted: Wanted) {
  const [apps, unhealthy, docker] = await Promise.all([
    appsOf(wanted),
    unhealthyApps(wanted),
    wanted.app || wanted.remoteApps ? null : wanted.api.get('/docker-apps').catch(() => null),
  ]);
  const rows: AppRow[] = [
    ...apps.filter(({ status }) => status === 'running').map((app) => appRow(app, unhealthy)),
    ...recordsOf(isRecord(docker) ? docker.apps : [])
      .filter(({ running, name }) => amount(running) && words(name))
      .map(({ name }): AppRow => ({ title: words(name), icon: 'container', level: 'success', state: 'Running', line: 'Docker' })),
  ];
  if (!rows.length) throw new ToolError('No app is running.');
  rows.sort((one, other) => one.title.localeCompare(other.title));
  return answerSource('apps', { running: rows.length, only: 'running', rows: rows.slice(0, 100) });
}

async function appStates(wanted: Wanted) {
  const [apps, unhealthy] = await Promise.all([appsOf(wanted), unhealthyApps(wanted)]);
  if (!apps.length) throw new ToolError(wanted.app ? 'That app is not installed. Read list_apps.' : 'No app is installed yet.');
  const rows = apps.map((app) => appRow(app, unhealthy));
  const order = ({ level, action }: AppRow) => ['error', 'warning', 'success'].indexOf(level) + (action ? 0 : 1);
  rows.sort((one, other) => order(one) - order(other) || one.title.localeCompare(other.title));
  return answerSource('apps', { running: apps.filter(({ status }) => status === 'running').length, rows: rows.slice(0, 100) });
}

const places: Record<string, [title: string, icon: string, line?: string]> = {
  Tailscale: ['Tailscale', 'shield', 'Also away from home'],
  Domain: ['Your domain', 'world', 'Wherever the domain leads'],
  'Local domain': ['HTTPS at home', 'lock'],
};
async function addresses(wanted: Wanted) {
  const [app] = wanted.app ? await appsOf(wanted) : [];
  if (wanted.app && !app) throw new ToolError('That app is not installed. Read list_apps.');
  const found = recordsOf(app ? app.addresses : (await serverNetwork(wanted.api)).addresses);
  if (!found.length) throw new ToolError(words(app?.reason) || 'There is no address yet. Read get_app for the reason.');
  const rows = found.map(({ label, url }) => {
    const [title, icon, line] = places[words(label)] ?? ['At home', 'home'];
    return { title, icon, url: words(url), ...(line && { line }) };
  });
  return answerSource('addresses', { name: words(app?.name) || 'Orbis', ...(app && { app: words(app.app) }), rows });
}

async function backups({ api }: Wanted) {
  const lane = await api.get('/system-backups/history');
  if (!isRecord(lane) || lane.available !== true)
    throw new ToolError('Memory Lane is not there on this server. Look for an update with get_updates.');
  const place = isRecord(lane.place) ? lane.place : {};
  const run = isRecord(lane.run) ? lane.run : {};
  const moments = recordsOf(lane.moments).filter(({ at }) => amount(at));
  moments.sort((one, other) => Number(one.at) - Number(other.at));
  const last = amount(moments.at(-1)?.at);
  const broken =
    words(lane.problem) ||
    (place.state === 'full' && 'The disk is full') ||
    (place.state === 'away' && 'The disk is not connected') ||
    (place.state === 'wrong' && 'The backup folder is unavailable');
  const failed = run.status === 'failed' ? words(run.message) || 'The last try failed' : '';
  const history = moments.slice(-60).map(({ at, apps, whole, why }) => ({
    at: Number(at),
    level:
      (whole === false && (why === 'hand' || why === 'schedule')) || recordsOf(apps).some(({ complete }) => complete === false)
        ? ('warning' as const)
        : ('success' as const),
  }));
  const incomplete = daysOf(history, Date.now(), undefined, 14).filter((day) => day.state === 'warning').length;
  const warning = failed || (history.at(-1)?.level === 'warning' && 'The last backup was incomplete') || (!last && 'No backup yet');
  const level: AnswerLevel = broken || lane.locked === true ? 'error' : warning ? 'warning' : 'success';
  return answerSource('backups', {
    level,
    line: broken || (lane.locked === true && 'The recovery key is missing') || warning || 'Backups are fine',
    last,
    next: amount(lane.next),
    free: amount(place.freeBytes),
    kept: moments.length,
    moments: history,
    incomplete,
  });
}

async function updates({ api }: Wanted) {
  const value = await readTool('get_updates', {}, api);
  const found = isRecord(value) ? value : {};
  const apps = recordsOf(found.apps);
  const release = isRecord(found.latest) ? words(found.latest.tag) : '';
  const build = isRecord(found.build) ? words(found.build.version) : '';
  const rows: ChangeRow[] = [
    ...(found.orbisUpdateAvailable === true ? [{ title: 'Orbis', icon: 'updates', before: build, after: release }] : []),
    ...apps.map(({ app, name, version, latest }) => ({
      title: words(name),
      icon: words(app),
      before: String(version ?? ''),
      after: String(latest ?? ''),
    })),
  ];
  if (!rows.length) throw new ToolError('Everything is up to date. Say so in one sentence, without a view.');
  return answerSource(
    'changes',
    { rows: rows.slice(0, 100), ...(apps.length && { action: 'update', button: apps.length > 1 ? 'Update apps' : 'Update' }) },
    {},
    'updates',
  );
}

/** What was changed in this answer, out of the approvals and not out of the words of the AI. */
async function changes({ message, target }: Wanted) {
  const rows = (message?.parts ?? []).flatMap((part): ChangeRow[] =>
    part.type === 'action' && part.state === 'done' && (!target || part.server?.id === target)
      ? (part.approval?.changes ?? []).map(({ label, before, after }) => ({
          title: label,
          ...(part.subject?.app && { icon: part.subject.app }),
          before: before ?? '',
          after,
        }))
      : [],
  );
  if (!rows.length) throw new ToolError('Nothing was changed in this answer yet.');
  return answerSource('changes', { rows: rows.slice(0, 100), ...(!target && { button: 'Undo', reply: 'Take these changes back' }) });
}

const written = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');
function capacity(bytes: number | undefined) {
  if (!bytes) return '';
  const unit = Math.min(5, Math.floor(Math.log2(bytes) / 10));
  return `${Number((bytes / 1024 ** unit).toFixed(1))} ${['B', 'KB', 'MB', 'GB', 'TB', 'PB'][unit]}`;
}

const memoryWords = (memory: ReturnType<typeof hardwareOf>['memory'], usable: number | undefined) =>
  [`${capacity(memory?.installedBytes ?? usable)} ${memory?.kind ?? ''}`.trim(), memory?.speed ? `${memory.speed} MT/s` : '']
    .filter(Boolean)
    .join(', ');

async function server({ api, peer }: Wanted) {
  const other = await peer?.();
  const [usage, software, orbis, network, devices] = other
    ? []
    : await Promise.all([
        homeUsage(api),
        api.get('/system/installed-software').catch(() => null),
        api.get('/system/build').catch(() => null),
        serverNetwork(api).catch(() => null),
        hardware(),
      ]);
  const parts: Input = other ? (isRecord(other.read) ? other.read : {}) : { usage, software, orbis, hardware: devices };
  const use = isRecord(parts.usage) ? parts.usage : isRecord(parts.load) ? parts.load : {};
  const system = isRecord(parts.software) ? parts.software : {};
  const build = isRecord(parts.orbis) ? parts.orbis : {};
  const { model, processor, graphics, drives, memory } = hardwareOf(parts.hardware);
  const rows: SpecRow[] = [
    { title: 'Processor', value: processor ?? '' },
    { title: 'Memory', value: memoryWords(memory, amount(use.memoryBytes)) },
    { title: 'Graphics', value: graphics.join(', ') },
    ...drives.map((drive) => ({
      title: drive.kind ?? 'Drive',
      value: [drive.name, capacity(drive.sizeBytes)].filter(Boolean).join(' '),
      icon: 'disk',
    })),
    { title: 'System', value: [system.osName, system.osVersion].map(words).filter(Boolean).join(' ') },
    { title: 'Docker', value: words(system.dockerVersion) },
    { title: 'Orbis', value: words(build.version) },
  ].filter(({ value }) => value);
  const away = other && other.read === undefined;
  return answerSource('server', {
    name: other?.name ?? 'This server',
    model,
    level: away ? 'error' : 'success',
    state: away ? 'Offline' : 'Online',
    address: other ? new URL(other.url).hostname : written(network?.internalIp),
    latency: other?.latency,
    url: other?.url,
    cpu: amount(use.cpuLoad),
    memory: amount(use.percentUsedMemory),
    disk: amount(use.percentUsed),
    rows,
  });
}

async function storage({ api, folder, storage, remoteDisk }: Wanted) {
  const input = folder && folder !== '/' ? { folder, depth: 1 } : { depth: 4 };
  if (folder?.split('/').includes('..')) throw new ToolError('Choose an absolute folder without ..');
  const measured = remoteDisk ? await remoteDisk(input) : await readTool('disk_use', input, api);
  if ('folder' in input && (!isRecord(measured) || measured.folder !== folder))
    throw new ToolError('No folder breakdown is available for that path.');
  const mount = storage ?? mainMount(measured);
  return { ...storageView(measured, mount), kind: 'storage' as const, title: mount === '/' ? 'Main disk' : mount.slice(0, 80) };
}

const sources: Record<string, Source> = {
  storage: { title: 'Main disk', kind: 'storage', read: storage },
  apps: { title: 'Apps', kind: 'apps', read: appStates },
  running: { title: 'Running apps', kind: 'apps', only: 'running', read: runningApps },
  addresses: { title: 'Addresses', kind: 'addresses', read: addresses },
  backups: { title: 'Backups', kind: 'backups', read: backups },
  updates: { title: 'Updates', kind: 'changes', read: updates },
  changes: { title: 'Changed', kind: 'changes', read: changes },
  server: { title: 'Server', kind: 'server', read: server },
  cpu: { title: 'Processor by app', kind: 'bars', read: (wanted) => byApp(wanted, ({ cpuPercent }) => amount(cpuPercent) ?? 0, 'percent', 'Now') },
  memory: { title: 'Memory by app', kind: 'bars', read: (wanted) => byApp(wanted, ({ memoryBytes }) => amount(memoryBytes) ?? 0, 'bytes', 'Now') },
  network: {
    title: 'Network by app',
    kind: 'bars',
    read: (wanted) =>
      byApp(
        wanted,
        ({ receivedBytes, transmittedBytes }) => (amount(receivedBytes) ?? 0) + (amount(transmittedBytes) ?? 0),
        'bytes',
        'Since their start',
      ),
  },
};
export const viewSources = Object.keys(sources);
export const sourceOf = (name: unknown) => (typeof name === 'string' && Object.hasOwn(sources, name) ? sources[name] : undefined);

const remoteSources = viewSources.filter((name) => !['changes', 'storage', 'server'].includes(name));
export const peerViewInput = {
  input: {
    source: { type: 'string', enum: remoteSources },
    app: { type: 'string', pattern: '^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$' },
  },
  required: ['source'],
} as const;

export async function peerViewData(input: Input, api: AgentApi) {
  const { source } = await fillView(input.source, { api, app: input.app as string | undefined });
  return source.data;
}

/** Orbis reads the numbers itself, so none of them passes through the answer of the AI. */
export async function fillView(name: unknown, wanted: Wanted): Promise<Filled> {
  const source = sourceOf(name);
  if (!source) throw new ToolError(`There is no such source. Use ${viewSources.join(', ')}.`);
  if (wanted.peer && remoteSources.includes(String(name))) {
    const data = await wanted.remoteView?.({ source: name, ...(wanted.app && { app: wanted.app }) }).catch(async (error: unknown) => {
      if (source.kind !== 'apps' || !wanted.remoteApps) throw error;
      return (await source.read(wanted)).data;
    });
    if (!isRecord(data)) throw new ToolError('The paired server returned an invalid view.');
    if (source.kind === 'apps') {
      if (wanted.place) data.place = wanted.place;
      for (const row of recordsOf(data.rows)) delete row.action;
    }
    if (source.kind === 'changes') {
      delete data.action;
      delete data.button;
      delete data.reply;
    }
    const unit = name === 'cpu' ? 'percent' : 'bytes';
    return {
      title: source.title,
      source: answerSource(
        source.kind as keyof AnswerData,
        data as AnswerData[keyof AnswerData],
        source.kind === 'bars' ? { 'rows.value': unit } : {},
        name === 'updates' ? 'updates' : undefined,
      ),
    };
  }
  const filled = await source.read(wanted);
  return { title: filled.title ?? source.title, source: filled };
}

export const writtenKinds = ['bars', 'facts'] as const;
/** Numbers only the AI has, for example out of a command. It sends rows, and Orbis ranks and draws them. */
export function writtenView(kind: unknown, rows: unknown, unit: unknown): AnswerViewSource {
  const given = recordsOf(rows);
  if (!given.length) throw new ToolError('Send rows such as [{"title":"Photos","value":12}].');
  const read = given.map((row) => ({ ...row, title: words(row.title) }));
  if (read.some(({ title }) => !title)) throw new ToolError('Every row needs a title.');
  if (kind === 'facts')
    return answerSource('facts', { rows: read.map((row: Input & { title: string }): FactRow => ({ ...row, value: String(row.value ?? '') })) });
  if (read.some((row: Input) => amount(row.value) === undefined)) throw new ToolError('Every value of bars is a number. Give bytes as bytes.');
  return answerSource(
    'bars',
    { rows: ranked(read.map((row: Input & { title: string }) => ({ ...row, value: Number(row.value) }))) },
    { 'rows.value': words(unit) || 'number' },
  );
}
