import { isIP } from 'node:net';
import { gt, valid } from 'semver';
import type { HostSensors, HostTelemetry, TaskHistory } from '@runtipi/common/schemas';
import { taskIsActive, taskLabels, taskProgressLabel, taskStates } from '@runtipi/common/schemas/task-labels';
import { figuresIn } from '@runtipi/common/schemas/theme/answer-format';
import { answerSource, type FactRow } from '@runtipi/common/schemas/theme/answer-kinds';
import type { AnswerViewSource } from '@runtipi/common/schemas/theme/answer-view';
import { interruptible } from '@/common/interruptible';
import { isRecord } from '@/common/values';
import { appStatus, desktopContext, serverAddresses } from '../agent-access/addresses';
import { AgentApi } from '../agent-access/agent-api';
import { hidePaths } from '../agent-access/agent-secrets';
import { serverTime } from '../agent-access/memory-lane-tools';
import type { MyAppsDto } from '../apps/dto/app.dto';
import type { ClusterStateService } from '../cluster/cluster-state.service';
import { privateAddress } from '../cluster/cluster-transport';
import type { HostUpdateStatus } from '../host-updates/host-updates.service';
import type { HistoryService } from '../system-backups/history.service';
import type { SystemService } from '../system/system.service';
import type { SavedConversation } from './assistant-store';
import { showView } from './assistant-view';
import { fillView } from './assistant-view-sources';

const english = {
  diskFree:
    /^(?:(?:how much )?(?:disk space|disk|storage|space) (?:is )?(?:free|left|available)|how much (?:free )?(?:disk space|storage|space) do i have left|how much free (?:disk space|storage|space) do i have|how much free (?:disk space|storage) is there)$/,
  diskUsed:
    /^(?:(?:how much )?(?:disk space|disk|storage|space) (?:is (?:being )?used|is in use|am i using|have i used)|used disk space|(?:what is (?:the |my )?)?disk usage)$/,
  diskTotal: /^(?:how much (?:disk space|storage) do i have in total|how big is (?:the|my) (?:main |system )?disk|total disk space)$/,
  memoryFree:
    /^(?:how much (?:ram|memory) (?:is free|is available|is left|do i have left)|how much free (?:ram|memory) do i have|how much free (?:ram|memory) is there)$/,
  memoryUsed:
    /^(?:how much (?:ram|memory) (?:is (?:being )?used|is in use|am i using|is the server using)|(?:what is (?:the |my )?)?(?:ram|memory) usage)$/,
  memoryTotal:
    /^(?:how much (?:ram|memory) (?:is (?:installed|in (?:this|the|my) server)|does (?:this|the|my) server have|do i have in total)|total (?:ram|memory))$/,
  cpu: /^(?:(?:what is (?:the |my )?(?:current )?)?(?:cpu|processor) (?:use|usage|load)|how busy is (?:the|my) (?:cpu|processor)|how much cpu (?:am i using|is in use|is being used))$/,
  load: /^(?:what is (?:the |my )?)?(?:cpu and (?:ram|memory)|(?:ram|memory) and cpu) usage$/,
  temperature:
    /^(?:(?:what is (?:the |my )?)?(?:cpu|processor|server) (?:temperature|temp)|how hot is (?:the|my|this) (?:server|cpu|processor)|what is the temperature of (?:the|this|my) (?:server|cpu|processor)|temperature)$/,
  uptime: /^(?:(?:what is (?:the |my )?)?(?:server )?uptime|how long has (?:the|my|this) server been (?:up|running|on))$/,
  ip: /^(?:what is (?:the |my |this )?)?(?:(?:(?:server|orbis)(?:'s)? (?:lan |local )?|lan |local )ip(?: address)?|(?:lan |local )?ip(?: address)? of (?:the server|my server|this server|orbis))$/,
  tailIp: /^(?:what is (?:the |my )?)?(?:server's |server |orbis )?tailscale ip(?: address)?(?: of (?:the server|my server|this server|orbis))?$/,
  domain: /^(?:what local domain is orbis using|what is (?:the|my) (?:server's |orbis )?local domain)$/,
  lan: /^(?:what is (?:the )?address (?:of|for) (.+) (?:at home|on (?:the )?(?:lan|home network))|what is (?:the )?(?:lan|home network) (?:address|url|link) (?:of|for) (.+)|what address do i (?:use|type)(?: on my phone)? to open (.+) (?:on wi-?fi|at home))$/,
  tail: /^what is (?:the )?(?:tailscale (?:address|url|link) (?:of|for) (.+)|(?:address|url|link) (?:of|for) (.+) on tailscale|(.+)'s tailscale (?:address|url|link))$/,
  address:
    /^(?:what is (?:the )?(?:address|url|link) (?:of|for) (.+)|what is (.+)'s (?:address|url|link)|what is (?:the |my )?(server|orbis) (?:address|url))$/,
  installed: /^(?:(?:which|what) apps (?:are installed|do i have installed|have i installed)|installed apps)$/,
  running:
    /^(?:(?:which|what) (?:docker )?(?:apps|containers) (?:are )?(?:currently )?running|running (?:docker )?(?:apps|containers)|what is (?:currently )?running(?: on (?:the|my|this) server)?)$/,
  stopped: /^(?:(?:which|what) apps are (?:currently )?stopped|stopped apps)$/,
  updates: /^(?:which|what) apps (?:need (?:updating|an update|updates)|have updates(?: available)?)$/,
  status: /^is (.+?) (?:currently )?running$/,
  update:
    /^(?:is there an update for orbis|is there an orbis update(?: available)?|are there (?:any )?orbis updates(?: available)?|is orbis up to date)$/,
  version:
    /^(?:(?:what|which) (?:orbis version|version of orbis) (?:am i (?:on|running|using)|is (?:running|installed))|what version is orbis|orbis version)$/,
  last: /^when was (?:my |the )?(?:last|latest) (?:backup(?: moment)?|memory lane moment)$/,
  next: /^when is (?:my |the )?next (?:backup(?: moment)?|memory lane moment)(?: scheduled)?$/,
  paired: /^(?:(?:what|which) (?:other )?servers (?:have i paired|are paired)|paired servers)$/,
  reachable:
    /^(?:are (?:my |the )?paired servers (?:reachable|online)|which paired servers are (?:reachable|online)|is (?:the )?paired server (.+) (?:reachable|online))$/,
  work: /^(?:what is orbis doing|what tasks are (?:running|active)|which tasks are running)$/,
};
type Kind = keyof typeof english;
type Question = { kind: Kind; name?: string };
const words = (text: string) => text.toLowerCase().trim().replace(/ +/g, ' ');

function question(text: string): Question | undefined {
  if (text.length > 160 || /[^a-zA-Z0-9 ’'?,.-]/.test(text)) return;
  const line = words(text)
    .replaceAll('’', "'")
    .replace(/[?.]$/, '')
    .trimEnd()
    .replace(/^please,? /, '')
    .replace(/,? please$/, '')
    .replace(/ (?:right )?now$/, '')
    .replace(/ rn$/, '')
    .replace(/^(?:what's|whats) /, 'what is ')
    .replace(' r ', ' are ')
    .replace(/^what is (?:the |my |this )?server's lan address$/, 'what is the lan address of this server')
    .replace(/^what is (?:the |my )?(tailscale|lan) address$/, 'what is the $1 address of this server');
  for (const [kind, pattern] of Object.entries(english)) {
    const match = pattern.exec(line);
    if (!match) continue;
    const name = match.slice(1).find(Boolean);
    if (
      name &&
      (!/^[a-z0-9-]+(?: [a-z0-9-]+){0,4}$/.test(name) ||
        name === 'it' ||
        /\b(?:that|those|other|one|them|and|or|if|why|then|when|yesterday|tomorrow|password|secret|token|key)\b/.test(name))
    )
      return;
    return {
      kind: kind as Kind,
      name: kind !== 'reachable' && name && ['orbis', 'server', 'the server', 'my server', 'this server'].includes(name) ? 'server' : name,
    };
  }
}

type Answer = { title: string; source: AnswerViewSource } | string | undefined;
const facts = (title: string, ...rows: FactRow[]) => ({ title, source: answerSource('facts', { rows }) });
const figure = (title: string, value: number, type: 'bytes' | 'percent'): FactRow => {
  const amount = figuresIn(type, [value])(value);
  return { title, value: amount.number, unit: amount.unit };
};
const fresh = (at: string, limit: number) => Date.parse(at) <= Date.now() && Date.now() - Date.parse(at) <= limit;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

async function usage(kind: Kind, api: AgentApi): Promise<Answer> {
  if (kind === 'temperature') {
    const sensors = (await api.get('/system/host-sensors')) as HostSensors;
    if (!sensors.available || sensors.stale !== false || !fresh(sensors.sampledAt, 30000) || sensors.omitted.temperatures) return;
    const temperatures = sensors.temperatures.filter((s) =>
      /coretemp|k10temp|zenpower|cpu[_ -]?thermal|\bcpu\b|package id|\btctl\b|\btdie\b/i.test(`${s.chip} ${s.label}`),
    );
    if (!temperatures.length || temperatures.some((s) => s.status !== 'available' || !Number.isFinite(s.celsius))) return;
    return facts('Temperature', {
      title: 'Hottest CPU sensor',
      value: String(Math.round(Math.max(...temperatures.map((s) => Number(s.celsius))))),
      unit: '°C',
    });
  }
  if (kind === 'diskFree' || kind === 'diskUsed' || kind === 'diskTotal') {
    const host = (await api.get('/system/host-telemetry')) as HostTelemetry;
    if (!host.available || host.stale !== false || !fresh(host.sampledAt, 30000)) return;
    const disks = host.filesystems.filter((d) => d.mount === '/');
    const disk = disks[0];
    if (disks.length !== 1 || !disk) return;
    const { sizeBytes: total, usedBytes: used, availableBytes: free } = disk;
    if (!count(total) || !total || !count(used) || !count(free) || used + free > total) return;
    return facts(
      'System disk',
      kind === 'diskFree' ? figure('Free', free, 'bytes') : kind === 'diskUsed' ? figure('Used', used, 'bytes') : figure('Total', total, 'bytes'),
    );
  }
  const data = (await api.get('/system/telemetry')) as Awaited<ReturnType<SystemService['getTelemetry']>>;
  if (!fresh(data.sampledAt, 3000)) return;
  const rows: FactRow[] = [];
  if (kind === 'uptime' || kind === 'cpu' || kind === 'load') {
    const { scope, uptimeSeconds: seconds, totalPercent: cpu } = data.cpu;
    if (scope !== 'host-proc') return;
    if (kind === 'uptime') {
      if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return;
      const [scale, unit] = seconds >= 86400 ? [86400, 'days'] : seconds >= 3600 ? [3600, 'hours'] : seconds >= 60 ? [60, 'min'] : [1, 's'];
      return facts('Uptime', { title: 'Since boot', value: String(Math.floor((seconds * 10) / scale) / 10), unit });
    }
    if (cpu === null || !Number.isFinite(cpu) || cpu < 0 || cpu > 100) return;
    rows.push(figure('CPU usage', cpu, 'percent'));
  }
  if (kind !== 'cpu') {
    const { scope, totalBytes: total, availableBytes: free } = data.memory;
    if (scope !== 'host-proc' || !count(total) || !total || !count(free) || free > total) return;
    if (kind === 'load') rows.push(figure('Memory usage', ((total - free) * 100) / total, 'percent'));
    else if (kind === 'memoryTotal') rows.push(figure('Total memory', total, 'bytes'));
    else if (kind === 'memoryFree') rows.push(figure('Available memory', free, 'bytes'));
    else if (kind === 'memoryUsed') rows.push(figure('Memory used', total - free, 'bytes'));
    else return;
  }
  return facts('This server', ...rows);
}

async function inventory(api: AgentApi) {
  const { installed, omitted } = (await api.call('GET', '/api/apps/installed', undefined, { 'x-orbis-context': 'desktop' })) as MyAppsDto;
  if (
    omitted ||
    !Array.isArray(installed) ||
    installed.length > 100 ||
    installed.some(({ app, info }) => !info.name.trim() || !info.urn || !['running', 'stopped'].includes(app.status))
  )
    return;
  if (new Set(installed.map(({ info }) => words(info.name))).size !== installed.length) return;
  return installed;
}

async function apps(kind: Kind, api: AgentApi): Promise<Answer> {
  const all = await inventory(api);
  if (!all) return;
  if (kind === 'updates') {
    if (all.some(({ app, metadata }) => !count(metadata.latestVersion) || !metadata.latestVersion || !count(app.version))) return;
    const rows = all
      .filter(({ app, metadata }) => app.version < metadata.latestVersion && app.ignoredVersion !== metadata.latestVersion)
      .map(({ info, metadata }) => ({ title: info.name, icon: info.urn, before: info.version, after: metadata.latestDockerVersion ?? '' }));
    if (!rows.length) return 'No app updates available.';
    if (rows.some((row) => !row.before || !row.after || row.before === row.after))
      return facts('App updates', ...rows.map(({ title, icon }) => ({ title, icon, value: 'Update available' })));
    return { title: 'App updates', source: answerSource('changes', { rows }) };
  }
  if (kind === 'running') return all.some(({ app }) => app.status === 'running') ? fillView('running', { api }) : undefined;
  const rows = all
    .filter(({ app }) => kind === 'installed' || app.status === kind)
    .map(({ info, app }) => ({ title: info.name, icon: info.urn, value: app.status === 'running' ? 'Running' : 'Stopped' }));
  return rows.length ? facts('Apps', ...rows) : `No apps ${kind}.`;
}

async function address({ kind, name }: Question, api: AgentApi, cluster: ClusterStateService): Promise<Answer> {
  const local = !name || name === 'server';
  if (local && kind === 'status') return;
  const app = local ? undefined : (await inventory(api))?.find(({ info }) => words(info.name) === name);
  if (!local) {
    if (!app) return;
    const state = await cluster.read();
    if ([state.serverName, ...state.peers.map((p) => p.name)].some((n) => words(n) === name)) return;
    const running = app.app.status === 'running';
    if (kind === 'status')
      return {
        title: 'App',
        source: answerSource('apps', {
          running: Number(running),
          rows: [{ title: app.info.name, icon: app.info.urn, state: running ? 'Running' : 'Stopped', level: running ? 'success' : 'warning' }],
        }),
      };
    if (!running || app.app.pendingRestart) return;
  }
  if (kind === 'tailIp') {
    const access = await api.get('/system/platform-access');
    if (!isRecord(access) || access.state !== 'connected' || !isRecord(access.nativeNode) || !Array.isArray(access.nativeNode.addresses)) return;
    const ips = access.nativeNode.addresses.filter((ip) => typeof ip === 'string' && isIP(ip));
    return ips.length ? facts('Tailscale', ...ips.map((value) => ({ title: `IPv${isIP(value)}`, value }))) : undefined;
  }
  const { userSettings: settings } = await desktopContext(api);
  if (kind === 'ip')
    return settings.internalIp && privateAddress(settings.internalIp)
      ? facts('This server', { title: 'LAN IP', value: settings.internalIp })
      : undefined;
  if (kind === 'domain') {
    const local = serverAddresses(settings).find((a) => a.label === 'Local domain');
    return local ? facts('Orbis', { title: 'Local domain', value: new URL(local.url).hostname }) : undefined;
  }
  const network = kind === 'lan' ? undefined : await api.get(app ? '/system/platform-access/apps' : '/system/platform-access');
  if (
    kind !== 'lan' &&
    (!isRecord(network) ||
      (app ? !isRecord(network.apps) || !isRecord(network.apps[app.info.urn]) : !network.state || network.state === 'unavailable'))
  )
    return;
  const routes = isRecord(network) && isRecord(network.apps) ? network.apps : {};
  const destinations = app ? appStatus(app, { settings, routes, tasks: new Map() }).addresses : serverAddresses(settings, network);
  const rows = destinations
    .filter((a) => kind === 'address' || a.label === (kind === 'lan' ? 'LAN address' : 'Tailscale'))
    .map(({ label, url }) => ({ title: label, url, icon: label === 'Tailscale' ? 'shield' : label === 'Domain' ? 'world' : 'home' }));
  if (!rows.length || rows.some(({ url, title }) => !/^https?:\/\//.test(url) || (title === 'LAN address' && !privateAddress(new URL(url).hostname))))
    return;
  return { title: 'Addresses', source: answerSource('addresses', { name: app?.info.name ?? 'Orbis', app: app?.info.urn, rows }) };
}

async function read(q: Question, api: AgentApi, cluster: ClusterStateService): Promise<Answer> {
  const { kind, name } = q;
  switch (kind) {
    case 'installed':
    case 'running':
    case 'stopped':
    case 'updates':
      return apps(kind, api);
    case 'status':
    case 'ip':
    case 'tailIp':
    case 'domain':
    case 'lan':
    case 'tail':
    case 'address':
      return address(q, api, cluster);
    case 'version':
    case 'update': {
      const build = await api.get('/system/build');
      if (!isRecord(build) || typeof build.version !== 'string' || !valid(build.version)) return;
      if (kind === 'version') return facts('Orbis', { title: 'Version', value: build.version });
      const latest = await api.get('/system/orbis-release');
      if (!isRecord(latest) || typeof latest.tag !== 'string' || !valid(latest.tag) || build.internalBuild) return;
      if (!gt(latest.tag, build.version)) return 'No Orbis update available.';
      if (!latest.imageManifestUrl) return;
      return { title: 'Orbis update', source: answerSource('changes', { rows: [{ title: 'Orbis', before: build.version, after: latest.tag }] }) };
    }
    case 'last':
    case 'next': {
      const lane = (await api.get('/system-backups/history')) as Awaited<ReturnType<HistoryService['read']>>;
      if (
        !lane.available ||
        lane.problem ||
        lane.locked ||
        (lane.place.state && lane.place.state !== 'ready') ||
        lane.run?.status === 'failed' ||
        !lane.zone
      )
        return;
      const newest = [...lane.moments].sort((a, b) => b.at - a.at)[0];
      if (kind === 'last' && !newest?.whole) return;
      const at = kind === 'last' ? newest?.at : lane.next;
      if (!count(at) || at === 0 || (kind === 'last' ? at > Date.now() : at <= Date.now())) return;
      const { date, time } = serverTime(at, lane.zone);
      return facts('Memory Lane', { title: kind === 'last' ? 'Last moment (server time)' : 'Next moment (server time)', value: `${date} ${time}` });
    }
    case 'paired':
    case 'reachable': {
      const { peers, serverName } = await cluster.read();
      const selected = name ? peers.filter((p) => words(p.name) === name) : peers;
      if (name && (selected.length !== 1 || words(serverName) === name)) return;
      if (!selected.length) return 'No paired servers.';
      if (new Set(selected.map((p) => words(p.name))).size !== selected.length) return;
      const rows = await Promise.all(
        selected.map(async (peer) => {
          const reply = await cluster.exchange<{ id: string }>(peer, { action: 'group', op: 'info' });
          if (reply.id !== peer.id) throw new Error('Unexpected server');
          return { title: peer.name, value: 'Reachable' };
        }),
      );
      return facts('Paired servers', ...rows);
    }
    case 'work': {
      const [history, host, lane] = await Promise.all([
        api.get('/tasks') as Promise<TaskHistory>,
        api.get('/host-updates/status') as Promise<HostUpdateStatus>,
        api.get('/system-backups/history') as ReturnType<HistoryService['read']>,
      ]);
      if (history.storage !== 'persistent' || !fresh(history.sampledAt, 3000) || !host.available || !lane.available || lane.problem) return;
      if (history.tasks.some((task) => task.status === 'unconfirmed' || !Object.hasOwn(taskStates, task.status))) return;
      const active = history.tasks.filter(taskIsActive);
      if (active.some((t) => t.server || !taskLabels[t.action])) return;
      const rows = active.map((t) => ({
        title: `${taskLabels[t.action]} ${t.displayName ?? t.appUrn.split(':')[0]}`,
        value: taskProgressLabel(t) ?? taskStates[t.status],
      }));
      if (host.job && ['queued', 'running', 'recovering'].includes(host.job.state)) rows.push({ title: 'Orbis update', value: host.job.state });
      if (lane.run?.status === 'running') rows.push({ title: 'Memory Lane backup', value: 'Running' });
      if (lane.restore?.status === 'running') rows.push({ title: 'Memory Lane restore', value: 'Running' });
      return rows.length ? facts('Current tasks', ...rows) : 'No active app tasks, Orbis update or Memory Lane jobs.';
    }
    default:
      return usage(kind, api);
  }
}

export async function instantAnswer(
  conversation: SavedConversation & { answeredByOrbis?: Record<string, string> },
  text: string,
  port: number,
  cluster: ClusterStateService,
  stop: AbortSignal,
) {
  const q = question(text);
  const { messages, secrets } = conversation;
  const person = messages.at(-2);
  const message = messages.at(-1);
  if (!q || person?.role !== 'person' || message?.role !== 'assistant' || !secrets || Object.keys(conversation.suggestions).length) return false;
  // What was said to the AI can change what a question means, like which server it is about.
  if (messages.some((m) => m !== message && m.role === 'assistant' && !conversation.answeredByOrbis?.[m.id])) return false;
  const previous = messages.at(-3);
  if (previous && conversation.answeredByOrbis?.[previous.id]) {
    const part = messages.at(-4)?.parts[0];
    const last = part?.type === 'text' ? question(part.text) : undefined;
    if (last?.kind === q.kind && last.name === q.name) return false;
  }
  const signal = AbortSignal.any([stop, AbortSignal.timeout(q.kind === 'running' ? 1500 : 75)]);
  const api = new AgentApi(port, conversation.userId, { name: 'Assistant', rights: [] }, (text) => text, undefined, signal);
  const answer = await interruptible(signal, () => read(q, api, cluster));
  if (!answer || signal.aborted) return false;
  const data = JSON.stringify(answer);
  if (data.includes('[hidden]') || data.includes('{{secret:') || JSON.stringify(secrets.clean(answer, undefined, hidePaths)) !== data) return false;
  if (typeof answer === 'string') message.parts.push({ type: 'text', text: answer });
  else showView(message, { title: answer.title }, secrets, undefined, answer.source);
  conversation.answeredByOrbis ??= {};
  conversation.answeredByOrbis[message.id] = person.id;
  return true;
}
