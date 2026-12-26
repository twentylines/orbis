import { privateName } from '../assistant/assistant-secrets';
import { interruptible } from '@/common/interruptible';
import { hideSensitiveLines } from '@/common/sensitive-lines';
import { containerReadiness } from '../system/container-telemetry.service';
import { appNetwork, appStatus, stoppedOnRequest } from './addresses';
import { ToolError } from './agent-input';
import { stripVTControlCharacters } from 'node:util';
import type Dockerode from 'dockerode';
import type { ContainerReading, ContainerTelemetry } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import { isRecord } from '@/common/values';
import type { TaskRecord as AppTask } from '@runtipi/common/schemas/task-history';
import { isIP } from 'node:net';
import { listeners, overlaps, own, portNotice, reason } from '../docker/published-ports';
import { appContainers, removableInstallContainer } from '../docker/app-containers';
import { joinLogFrames, readBoundedLog } from '../docker/container-logs';
import { awaitedHelpers, hasFinished } from '../docker/finished-containers';
import { hideSecrets } from '../tasks/task-failure';
import type { AgentApi } from './agent-api';
import { hidePaths, hideSecretLines } from './agent-secrets';
import type { InstalledApp, Tool } from './agent-tools';

type Input = Record<string, unknown>;
type TaskRecord = {
  id: string;
  appUrn?: string;
  server?: string | AppTask['server'];
  action?: string;
  status?: string;
  phase?: string;
  createdAt?: string;
  updatedAt?: string;
  finishedAt?: string | null;
  error?: string;
  portChanges?: AppTask['portChanges'];
};
type Cause = {
  code: string;
  summary: string;
  evidence: string[];
  next: string;
};

type LogEntry = { line: string; count: number };

const MAX_CONTAINERS = 24;
const MAX_FAILING_LOGS = 6;
const MAX_OVERVIEW_APPS = 25;

const LOG_TAIL_LINES = 150;
const MAX_ERROR_LINES = 8;
const MAX_LINE_CHARS = 240;
const MAX_HEALTH_OUTPUT_CHARS = 400;

const CONTAINER_TIMEOUT_MS = 3000;
const OVERALL_TIMEOUT_MS = 12_000;
const CONCURRENCY = 6;

const appInput = {
  type: 'string',
  pattern: '^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$',
  description: 'App id as name:store, from list_apps. Omit for a short list of all unhealthy or stopped apps.',
} as const;

const DB_CONTAINER_NAME = /(?:^|[-_\s])(?:db|postgres|postgresql|mysql|mariadb|mongo|mongodb|redis|valkey)(?:$|[-_\d\s:])/i;
const LIFECYCLE_ACTIONS = new Set(['settings', 'start', 'stop', 'restart', 'install', 'update', 'restore', 'reset']);

function validTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.startsWith('0001-')) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? new Date(parsed).toISOString() : null;
}

function truncate(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

export function redactDiagnosticText(text: string, privateText?: (text: string) => string): string {
  const plain = stripVTControlCharacters(text);
  const masked = hideSecretLines(hideSecrets(plain))
    .split('\n')
    .map((line) => {
      const missing =
        /\b(?:missing (?:required )?environment variable ([A-Z][A-Z0-9_]+)|(?:required )?environment variable ([A-Z][A-Z0-9_]+) is not set)\s*$/i.exec(
          line,
        );
      if (missing) return `Missing environment variable ${missing[1] ?? missing[2]}`;
      return hideSensitiveLines(line);
    })
    .join('\n');
  const captured = privateText ? privateText(masked) : masked;
  return hidePaths(captured);
}

export function exitCodeMeaning(exitCode: number | null, oomKilled: boolean | null): string | null {
  if (exitCode === null) return null;
  if (exitCode === 0) return 'exited normally';
  if (exitCode === 137) {
    if (oomKilled === true) return 'out of memory';
    if (oomKilled === false) return 'killed (SIGKILL)';
    return 'killed (SIGKILL; out of memory unknown)';
  }
  if (exitCode === 139) return 'crash (SIGSEGV)';
  if (exitCode === 134) return 'crash (SIGABRT)';
  if (exitCode === 132) return 'crash (SIGILL)';
  if (exitCode === 126) return 'command not executable';
  if (exitCode === 127) return 'command not found';
  if (exitCode === 143) return 'stopped (SIGTERM)';
  if (exitCode === 125) return 'Docker run failed';
  if (exitCode === 1) return 'application error';
  if (exitCode > 128 && exitCode < 165) return `terminated by signal ${exitCode - 128}`;
  return 'unknown';
}

function isFramedDockerStream(raw: Buffer): boolean {
  if (raw.length < 8) return false;
  const streamType = raw[0];
  if (streamType !== 1 && streamType !== 2 && streamType !== 3) return false;
  if (raw[1] !== 0 || raw[2] !== 0 || raw[3] !== 0) return false;
  const length = raw.readUInt32BE(4);
  return length > 0 && length <= raw.length - 8;
}

async function readContainerLog(docker: Dockerode, id: string, since: number, tty: boolean, signal: AbortSignal): Promise<string> {
  const raw = await bounded(signal, (abort) => readBoundedLog(docker, id, since, abort, LOG_TAIL_LINES));
  return (!tty && isFramedDockerStream(raw) ? joinLogFrames(raw, true) : raw).toString('utf8');
}

function bounded<T>(signal: AbortSignal, run: (abort: AbortSignal) => Promise<T>) {
  const abort = AbortSignal.any([signal, AbortSignal.timeout(CONTAINER_TIMEOUT_MS)]);
  return interruptible(abort, () => run(abort));
}

const TIMESTAMP_PREFIX = /^(?:\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?\s*)+/;
const ERROR_LINE =
  /\b(?:fatal|panic|crit(?:ical)?|err(?:or)?|emerg|alert|exception|traceback|unhandled|failed|failure|denied|refused|unreachable|timed? out|cannot|could not|unable to|missing|not found|not set|must be set|already in use|already allocated|no space left|out of memory|oom|killed|segfault|segmentation fault|exec format|manifest unknown|pull access denied|read-only file system|permission denied|operation not permitted|EADDRINUSE|ENOSPC|EACCES|EPERM|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EROFS|EDQUOT)\b/i;
const BENIGN_ERROR_WORD = /\b(?:0 errors?|errors?\s*[:=]\s*0|no errors?|error_count\s*[:=]\s*0|level=(?:info|debug))\b/i;

export function extractErrorLines(rawLog: string, privateText?: (text: string) => string): LogEntry[] {
  const redacted = redactDiagnosticText(rawLog, privateText);
  const rawLines = redacted
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!rawLines.length) return [];

  const selected = rawLines.filter((line) => ERROR_LINE.test(line) && !BENIGN_ERROR_WORD.test(line));

  const counts = new Map<string, { line: string; count: number; order: number }>();
  let order = 0;
  for (const rawLine of selected) {
    const cleaned = truncate(rawLine.replace(TIMESTAMP_PREFIX, '').trim() || rawLine, MAX_LINE_CHARS);
    const key = cleaned.replace(/\s+/g, ' ');
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
      existing.order = ++order;
    } else {
      counts.set(key, { line: cleaned, count: 1, order: ++order });
    }
  }
  return [...counts.values()]
    .sort((a, b) => a.order - b.order)
    .slice(-MAX_ERROR_LINES)
    .map(({ line, count }) => ({ line, count }));
}

async function runPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        const item = items[index];
        if (item !== undefined) results[index] = await fn(item, index);
      }
    }),
  );
  return results;
}

function maskSettings(config: unknown, protect?: (text: string) => string) {
  if (!isRecord(config)) return protect;
  return (text: string) => {
    const masked = hideSecrets(text, config);
    return protect ? protect(masked) : masked;
  };
}

function taskTimestampMs(task: TaskRecord): number {
  const parsed = Date.parse(task.finishedAt ?? task.updatedAt ?? task.createdAt ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function appTasks(tasks: TaskRecord[], urn: string, app: Input | null) {
  const created = Number(app?.createdAt ?? 0);
  return tasks.filter((task) => !task.server && task.appUrn === urn && (!created || taskTimestampMs(task) >= created * (created < 1e12 ? 1000 : 1)));
}

function latestTask(tasks: TaskRecord[], found: InstalledApp) {
  return appTasks(tasks, String(found.info.urn), found.app)
    .filter((t) => LIFECYCLE_ACTIONS.has(t.action ?? ''))
    .sort((a, b) => taskTimestampMs(b) - taskTimestampMs(a))[0];
}

const unchecked = (reading: ContainerReading) => !reading.finished && (reading.health === 'unknown' || reading.state === 'unknown');
const failing = (state: string, health: string, oom: boolean | null | undefined) =>
  (state !== 'running' && state !== 'unknown') || health === 'unhealthy' || health === 'starting' || oom === true;

async function inspect(
  urn: string,
  docker: Dockerode | undefined,
  readings: ContainerReading[],
  signal: AbortSignal,
  privateText?: (text: string) => string,
) {
  const listed = docker ? await bounded(signal, (abort) => appContainers(docker, urn as AppUrn, abort)).catch(() => null) : null;
  const items =
    listed?.own.map(({ Id, Names, State, Labels }) => ({
      id: Id,
      name: Names[0]?.replace(/^\//, '') ?? Id.slice(0, 12),
      state: State,
      service: Labels?.['com.docker.compose.service'] ?? null,
    })) ?? readings;
  const selected = items.slice(0, MAX_CONTAINERS);
  const checks = await runPool(selected, CONCURRENCY, async ({ id }) =>
    docker && listed ? bounded(signal, (abortSignal) => docker.getContainer(id).inspect({ abortSignal })).catch(() => null) : null,
  );
  const awaited = awaitedHelpers(checks.map((item) => item?.Config?.Labels));
  const secrets: Record<string, string> = {};
  let count = 0;
  for (const check of checks)
    for (const entry of check?.Config?.Env ?? []) {
      const end = entry.indexOf('=');
      if (end > 0 && privateName(entry.slice(0, end))) secrets[`secret${count++}`] = entry.slice(end + 1);
    }
  const clean = (text: string) => truncate(redactDiagnosticText(hideSecrets(text, secrets), privateText), MAX_HEALTH_OUTPUT_CHARS);
  let logs = 0;
  const containers = await runPool(selected, CONCURRENCY, async (item, index) => {
    const check = checks[index];
    const reading = readings.find((row) => row.id === item.id);
    const current = check?.State;
    const ready = check && current ? containerReadiness(check) : reading?.readiness;
    const state = current?.Status ?? reading?.state ?? item.state ?? 'unknown';
    const status = current ? (current.Health?.Status ?? 'not-configured') : (reading?.health ?? 'unknown');
    const started = validTimestamp(current?.StartedAt);
    const finished = validTimestamp(current?.FinishedAt);
    const last = current?.Health?.Log?.at(-1);
    const oomKilled = ready?.oomKilled ?? null;
    const exitCode = state === 'running' && !oomKilled && !current?.ExitCode ? null : (current?.ExitCode ?? null);
    const finishedHelper = reading?.finished === true || Boolean(check && current && hasFinished(check, awaited));
    const problem = !finishedHelper && failing(state, status, oomKilled);
    let errorLines: LogEntry[] | undefined;
    if (problem && docker && check && started && logs++ < MAX_FAILING_LOGS) {
      const raw = await readContainerLog(docker, item.id, Date.parse(started) / 1000, check.Config?.Tty === true, signal).catch(() => null);
      if (raw !== null) errorLines = extractErrorLines(hideSecrets(raw, secrets), privateText);
    }
    return {
      id: item.id,
      name: item.name,
      service: check?.Config?.Labels?.['com.docker.compose.service'] ?? item.service,
      state,
      started,
      since: (state === 'exited' || state === 'dead' ? finished : null) ?? started ?? 'unknown',
      exitCode,
      exitMeaning: exitCodeMeaning(exitCode, oomKilled),
      restartCount: ready?.restartCount ?? 'unknown',
      oomKilled,
      health: {
        status,
        failingStreak: ready?.failingStreak,
        lastCheckExitCode: ready?.lastCheckExitCode,
        lastCheckAt: ready?.lastCheckAt,
        lastCheckIssue: ready?.lastCheckIssue,
        healthcheckPort: ready?.healthcheckPort,
        configuredPort: ready?.configuredPort,
        ...(last?.Output && started && Date.parse(last.End) >= Date.parse(started) && { lastOutput: clean(last.Output) }),
      },
      memory: { usedBytes: reading?.memoryBytes ?? null, limitBytes: reading?.memoryLimitBytes ?? (check?.HostConfig?.Memory || null) },
      ...(finishedHelper && { finishedHelper }),
      ...(!current && { unreadable: true }),
      ...(current?.Error && { error: clean(current.Error) }),
      ...(errorLines?.length && { errorLines }),
      ...(problem && !errorLines && { logsUnavailable: true }),
    };
  });
  const partial =
    !listed ||
    items.length > selected.length ||
    containers.some((c) => !c.finishedHelper && (c.unreadable || c.state === 'unknown' || c.health.status === 'unknown'));
  return { containers, partial, clean };
}

type Container = Awaited<ReturnType<typeof inspect>>['containers'][number];
function causesOf(found: InstalledApp, failed: Container[], reason: string | undefined, percent?: number) {
  const causes: Cause[] = [];
  const custom = String(found.info.urn).endsWith(':_user');
  const settings = custom ? 'set_app_overrides' : 'change_app_settings';
  const lines = [reason, ...failed.flatMap((c) => [c.error, c.health.lastOutput, ...(c.errorLines ?? []).map((e) => e.line)])].filter(
    (line): line is string => !!line,
  );
  const match = (pattern: RegExp) => [...new Set(lines.filter((line) => pattern.test(line)))].slice(0, 2);
  const add = (code: string, summary: string, next: string, evidence: string[]) => {
    if (evidence.length) causes.push({ code, summary, next, evidence: evidence.slice(0, 4) });
  };
  add(
    'out_of_memory',
    'Docker reports that a container ran out of memory.',
    'set_app_overrides',
    failed.filter((c) => c.oomKilled).map((c) => `${c.name} was killed for using too much memory.`),
  );
  add(
    'port_in_use',
    'Another process is using a required port.',
    settings,
    match(/\b(?:EADDRINUSE|address already in use|port(?: \d+)? (?:(?:is )?already (?:allocated|in use)|is used by [^\s]+))\b/i),
  );
  const disk = match(/\b(?:ENOSPC|no space left on device|disk full)\b/i);
  if (disk.length && typeof percent === 'number') disk.push(`The server disk is ${percent}% full.`);
  add('disk_full', 'A write failed for lack of space.', 'disk_use', disk);
  add(
    'wrong_architecture',
    'The image or executable may not support this server architecture.',
    'get_app',
    match(/exec format error|no matching manifest for|unsupported architecture/i),
  );
  add(
    'image_not_found',
    'The registry could not supply the requested image.',
    found.app ? (custom ? 'set_app_overrides' : 'update_app') : 'get_app',
    match(/manifest (?:unknown|for .+ not found)|pull access denied|repository does not exist/i),
  );
  add(
    'permission_denied',
    'A container operation was denied. Check file and folder permissions.',
    'set_app_overrides',
    match(/\b(?:EACCES|EPERM|permission denied|operation not permitted|read-only file system)\b/i).filter((line) => !/\bbind\b/i.test(line)),
  );
  const missing = match(
    /(?:missing|unset|required) (?:required )?env(?:ironment)? var(?:iable)?\b|env(?:ironment)? variable \S+ (?:is )?(?:required|missing|not set)/i,
  );
  const config = found.app?.config;
  if (isRecord(config) && found.info.catalog_format !== 'umbrel')
    for (const field of found.info.form_fields ?? []) {
      if (
        field.required &&
        field.type !== 'random' &&
        field.default === undefined &&
        (config[field.env_variable] == null || config[field.env_variable] === '')
      )
        missing.push(`Missing required setting ${field.env_variable}`);
    }
  add('missing_variable', 'A required environment variable or app setting is missing.', settings, missing);

  add(
    'database_unreachable',
    'The app could not connect to its database.',
    'control_app',
    match(/ECONNREFUSED|connection refused|could not connect|connection timed out/i).filter(
      (line) => DB_CONTAINER_NAME.test(line) || /\b(database|postgres|mysql|redis|mongodb)\b/i.test(line),
    ),
  );
  for (const { health: h, name, state } of failed) {
    if (state === 'running' && h.status === 'unhealthy' && h.healthcheckPort && h.configuredPort && h.healthcheckPort !== h.configuredPort)
      add('healthcheck_wrong', 'The failing health check uses a different port from the configured port.', 'set_app_overrides', [
        `${name} checks ${h.healthcheckPort} but is configured for ${h.configuredPort}`,
      ]);
  }
  if (!causes.length)
    for (const c of failed) {
      const evidence = [`${c.name} exited with code ${c.exitCode}`];
      if (c.exitCode === 126 || c.exitCode === 127)
        add('command_not_found', 'The startup command was missing or could not run.', 'set_app_overrides', evidence);
      if (c.exitCode === 1 || c.exitCode === 139 || c.exitCode === 134)
        add('container_crash', 'A container process exited with an error.', c.exitCode === 1 ? 'get_app_logs' : 'control_app', evidence);
    }
  return causes;
}

export async function installationConflict(docker: Dockerode | undefined, task: TaskRecord, stop?: AbortSignal) {
  if (task.action !== 'install' || task.status !== 'failed' || task.server || !task.appUrn) return;
  const name = /container name ["']?\/?([a-z0-9_.-]+)["']? is already in use/i.exec(task.error ?? '')?.[1];
  if (!name) return;
  const unknown = { name, occupied: null, summary: 'Docker could not confirm whether the container name is still in use.' };
  if (!docker) return unknown;
  const signal = AbortSignal.any([AbortSignal.timeout(2000), ...(stop ? [stop] : [])]);
  try {
    const rows = await interruptible(signal, () => docker.listContainers({ all: true, size: true, filters: { name: [name] }, abortSignal: signal }));
    const current = rows.find((row) => row.Names.includes('/' + name));
    if (!current)
      return {
        name,
        occupied: false,
        next: 'install_app',
        summary: 'The conflicting container is gone. Read get_app and retry install_app. No cleanup is needed.',
      };
    const labels = current.Labels;
    const project = labels?.['com.docker.compose.project'];
    const managed = labels?.['runtipi.managed'] === 'true' && labels['runtipi.appurn'];
    const owner =
      managed && /^[\w-]+:[\w-]+$/.test(managed)
        ? 'Orbis app ' + managed
        : project && /^[\w.-]{1,128}$/.test(project)
          ? 'Compose project ' + project
          : 'Unknown creator';
    const removable = removableInstallContainer(current, task.appUrn as AppUrn);
    return {
      name,
      occupied: true,
      state: current.State,
      owner,
      removable,
      ...(removable
        ? {
            next: 'install_app',
            summary: 'Install again to remove this empty, stopped Orbis container and retry in one approval. Volumes and app data stay.',
          }
        : { summary: 'The container is in use, contains data or does not belong to this install. Leave it alone.' }),
    };
  } catch {
    return unknown;
  }
}

async function diagnose(api: AgentApi, docker: Dockerode | undefined, signal: AbortSignal, urn?: string, protect?: (text: string) => string) {
  const [{ installed, omitted: missing = 0 }, telemetry, history, load, network] = await Promise.all([
    urn
      ? (api.get('/apps/:urn', { urn }) as Promise<InstalledApp>).then((app) => ({ installed: [app], omitted: 0 }))
      : (api.get('/apps/installed') as Promise<{ installed: InstalledApp[]; omitted?: number }>),
    (api.get('/system/containers') as Promise<ContainerTelemetry>).catch(() => null),
    (api.get('/tasks') as Promise<{ tasks: TaskRecord[] }>).catch(() => null),
    (api.get('/system/load') as Promise<{ percentUsed: number }>).catch(() => null),
    appNetwork(api),
  ]);
  let networkPorts: ReturnType<typeof listeners> | undefined;
  async function holderOf(app: string, evidence: string[]) {
    const match = /(?:\b(tcp|udp) )?(\[[\da-f:]+\]|[\d.]+):(\d{1,5})\b(?:\/(tcp|udp)\b)?/i.exec(evidence.join(' '));
    if (!match) return;
    const protocol = (match[1] ?? match[4])?.toLowerCase();
    const address = match[2]?.replace(/^\[|\]$/g, '');
    if (!protocol || !address || !isIP(address)) return;
    const binding = { address, protocol, port: Number(match[3]) };
    networkPorts ??= listeners();
    const holders = (await networkPorts)?.listeners.filter((item) => overlaps(binding, item) && !own(app as AppUrn, item));
    const holder = holders?.length === 1 ? holders[0] : undefined;
    if (!holder || !(holder.stub || holder.program || holder.owner?.program || holder.owner?.app)) return;
    return reason(holder, async (urn) => {
      const found = installed.find((entry) => entry.info.urn === urn) ?? ((await api.get('/apps/:urn', { urn })) as InstalledApp);
      return typeof found.info.name === 'string' ? found.info.name : undefined;
    });
  }
  const rows = installed.map((found) => {
    const app = String(found.info.urn);
    const latest = latestTask(history?.tasks ?? [], found);
    const readings = telemetry?.available ? telemetry.containers.filter((c) => c.appUrn === app) : [];
    const status = found.app?.status;
    const intentional = status === 'stopped' && latest?.action === 'stop' && latest.status === 'succeeded';
    const { reason: _, ...where } = appStatus(found, { ...network, tasks: new Map() });
    const data = { app, name: found.info.name ?? app, status, ...where };
    return { found, readings, latest, intentional, data };
  });
  async function check({ found, readings, latest, intentional, data }: (typeof rows)[number]) {
    if (intentional)
      return {
        ...data,
        intentional,
        stoppedAt: latest?.finishedAt ?? latest?.updatedAt,
        healthy: null,
        summary: stoppedOnRequest,
        containers: [],
        causes: [],
      };
    const present = found.app && data.status !== 'missing';
    const { containers, partial, clean } = await inspect(
      data.app,
      present ? docker : undefined,
      readings,
      signal,
      maskSettings(found.app?.config, protect),
    );
    const active = containers.filter((c) => !c.finishedHelper);
    const failed = active.filter((c) => failing(c.state, c.health.status, c.oomKilled));
    const since = Math.max(0, ...active.map((c) => (c.started ? Date.parse(c.started) : 0)));
    const failure = latest && ['failed', 'interrupted'].includes(latest.status ?? '') && taskTimestampMs(latest) > 0;
    const lastFailedTask = failure
      ? {
          id: latest.id,
          action: latest.action,
          status: latest.status,
          phase: latest.phase,
          at: latest.finishedAt ?? latest.updatedAt,
          reason: latest.error ? clean(latest.error) : 'unknown',
          historical: taskTimestampMs(latest) < since || (data.status === 'running' && !failed.length),
        }
      : undefined;
    const blocker = !present && latest ? await installationConflict(docker, latest, signal) : undefined;
    const issue = data.status !== 'running' || failed.length > 0;
    const causes = issue ? causesOf(found, failed, lastFailedTask?.historical ? undefined : lastFailedTask?.reason, load?.percentUsed) : [];
    const conflict = causes.find((c) => c.code === 'port_in_use');
    if (conflict && !conflict.evidence.some((line) => /\bport \d+ is used by /i.test(line))) {
      const owner = await holderOf(data.app, conflict.evidence);
      conflict.evidence.push(owner ? clean(owner) : 'The current port holder is unknown.');
    }
    const healthy = issue || found.app?.pendingRestart ? false : partial ? null : active.length > 0;
    function explain() {
      if (blocker) return blocker.summary;
      if (causes[0]) return causes[0].summary;
      if (!present) return 'This app is not installed.';
      if (healthy === null) return 'Orbis could not verify the container state. Try again when Docker responds.';
      if (healthy)
        return active.some((c) => c.health.status === 'healthy')
          ? 'The containers are running and configured health checks pass.'
          : 'The containers are running. No health checks are configured.';
      if (data.status !== 'running') return `The app is ${data.status}.`;
      if (failed.length) return 'Some containers are not healthy. The cause is unknown.';
      return found.app?.pendingRestart ? 'Restart the app to apply its saved settings.' : 'The app is marked running but no containers are present.';
    }
    const next = blocker
      ? 'next' in blocker
        ? blocker.next
        : 'get_task'
      : (causes[0]?.next ?? (present ? (data.status === 'stopped' || found.app?.pendingRestart ? 'control_app' : 'get_app_logs') : 'get_app'));
    return {
      ...data,
      ...(!present && { installed: false, status: 'not_installed' }),
      healthy,
      summary: explain(),
      ...(partial && present && { partial: true }),
      containers: urn
        ? containers
        : failed.slice(0, 3).map(({ name, state, exitCode, exitMeaning, oomKilled }) => ({ name, state, exitCode, exitMeaning, oomKilled })),
      ...(lastFailedTask && { lastFailedTask }),
      ...(blocker && { conflict: blocker }),
      ...(latest?.portChanges?.length && { portChanges: latest.portChanges.map((notice) => portNotice(notice, String(data.name), latest.action)) }),
      causes: urn ? causes : causes.slice(0, 2),
      ...(!healthy && { next }),
    };
  }
  if (urn && rows[0]) return check(rows[0]);
  const stops = rows.filter((row) => row.intentional);
  const stopped = stops.slice(0, MAX_OVERVIEW_APPS).map(({ data }) => ({ ...data, summary: stoppedOnRequest, intentional: true }));
  const concerns = rows.filter(
    ({ data, readings, intentional }) =>
      !intentional &&
      (data.status !== 'running' ||
        data.pendingRestart ||
        !readings.length ||
        readings.some((c) => unchecked(c) || (!c.finished && failing(c.state, c.health, c.readiness?.oomKilled)))),
  );
  const checked = await runPool(concerns.slice(0, MAX_OVERVIEW_APPS), 3, check);
  const unhealthy = checked.filter((row) => row.healthy === false);
  const unknown = checked.filter((row) => row.healthy === null);
  const omitted = missing + concerns.length - checked.length + stops.length - stopped.length;
  const partial =
    !telemetry?.available || !!telemetry.omitted || !!omitted || concerns.some((row) => row.readings.some(unchecked)) || unknown.length > 0;
  const healthy = unhealthy.length ? false : partial || stops.length ? null : true;
  return {
    healthy,
    installedCount: installed.length + missing,
    stopped,
    stoppedCount: stops.length,
    unhealthy,
    unhealthyCount: unhealthy.length,
    ...(unknown.length && { unknown, unknownCount: unknown.length }),
    ...(healthy && { summary: 'All installed apps are healthy.' }),
    ...(partial && { partial: true }),
    ...(omitted && { omitted }),
  };
}

export const diagnosisTools: Record<string, Tool> = {
  diagnose_app: {
    access: 'view',
    title: 'Diagnose an app',
    description:
      'Diagnose why an app or its containers fail, restart or stay stopped: addresses, container states, exit codes, health checks, memory, last failed task, redacted error log lines, ranked causes with evidence and the next tool to fix it. Pass the app id even after a failed install to check who currently owns a conflicting container name. Omit app for unhealthy or stopped installs.',
    input: { app: appInput },
    run: async (input, { api, docker, privateText, signal: parent }) => {
      const timeout = AbortSignal.timeout(OVERALL_TIMEOUT_MS);
      const signal = parent ? AbortSignal.any([timeout, parent]) : timeout;
      try {
        return await interruptible<unknown>(signal, () => diagnose(api, docker, signal, input.app as string | undefined, privateText));
      } catch (error) {
        if (signal.aborted) throw new ToolError('Orbis could not finish checking the containers in time. Try a single app or read list_apps.');
        throw error;
      }
    },
  },
};
