import { privateName } from '../assistant/assistant-secrets';
import { interruptible } from '../assistant/assistant-apps';
import { hideSensitiveLines } from '@/common/sensitive-lines';
import { containerReadiness } from '../system/container-telemetry.service';
import { appNetwork, appStatus as destinations } from './addresses';
import { ToolError } from './agent-input';
import { stripVTControlCharacters } from 'node:util';
import type Dockerode from 'dockerode';
import type { ContainerReading, ContainerTelemetry } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import { isRecord } from '@/common/values';
import { appContainers } from '../docker/app-containers';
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
  server?: string;
  action?: string;
  status?: string;
  phase?: string;
  createdAt?: string;
  updatedAt?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string;
  log?: string;
};
type SystemLoad = {
  diskUsed?: number;
  diskSize?: number;
  percentUsed?: number;
  diskStatus?: string;
  memoryTotal?: number;
  percentUsedMemory?: number;
};

type DiagnosisDeps = { docker: Dockerode | undefined; signal: AbortSignal };

type CauseCode =
  | 'port_in_use'
  | 'disk_full'
  | 'permission_denied'
  | 'missing_variable'
  | 'database_unreachable'
  | 'wrong_architecture'
  | 'image_not_found'
  | 'out_of_memory'
  | 'healthcheck_wrong'
  | 'command_not_found'
  | 'container_crash';

type Cause = {
  code: CauseCode;
  summary: string;
  evidence: string[];
  next: string;
};

type LogEntry = { line: string; count: number };

type ContainerHealth = {
  status: string;
  failingStreak?: number;
  lastCheckExitCode?: number;
  lastCheckAt?: string;
  lastOutput?: string;
  lastCheckIssue?: string;
  healthcheckPort?: number;
  configuredPort?: number;
};

type ContainerDiagnosis = {
  id: string;
  name: string;
  service: string | null;
  state: string;
  since: string;
  exitCode: number | null;
  exitMeaning: string | null;
  restartCount: number | 'unknown';
  oomKilled: boolean | null;
  health: ContainerHealth;
  memory: {
    usedBytes: number | null;
    limitBytes: number | null;
  };
  finishedHelper?: true;
  unreadable?: true;
  errorLines?: LogEntry[];
  logsUnavailable?: true;
};

type RawContainerEvidence = {
  container: ContainerDiagnosis;
  failing: boolean;
  rawLog: string;
  stateError: string;
  tty: boolean;
  mask: (text: string) => string;
};

type FailedTaskInfo = {
  summary: {
    id: string;
    action: string;
    status: string;
    phase?: string;
    at: string;
    reason: string;
  };
  current: boolean;
  rawError: string;
  rawLog: string;
};

const MAX_CONTAINERS = 24;
const MAX_FAILING_LOGS = 6;
const MAX_OVERVIEW_APPS = 25;
const MAX_OVERVIEW_INSPECT = 12;
const LOG_TAIL_LINES = 150;
const MAX_ERROR_LINES = 8;
const MAX_LINE_CHARS = 240;
const MAX_HEALTH_OUTPUT_CHARS = 400;
const MAX_TASK_ERROR_CHARS = 400;
const CONTAINER_TIMEOUT_MS = 3000;
const OVERALL_TIMEOUT_MS = 12_000;
const CONCURRENCY = 6;

const appInput = {
  type: 'string',
  pattern: '^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$',
  description: 'App id as name:store, from list_apps. Omit for a short list of all unhealthy or stopped apps.',
} as const;

const CAUSE_PRIORITY: Record<CauseCode, number> = {
  out_of_memory: 1,
  port_in_use: 2,
  disk_full: 3,
  wrong_architecture: 4,
  image_not_found: 5,
  missing_variable: 6,
  permission_denied: 7,
  database_unreachable: 8,
  healthcheck_wrong: 9,
  command_not_found: 10,
  container_crash: 11,
};

const ARCH_MAP: Record<string, string> = {
  x64: 'amd64',
  arm64: 'arm64',
  arm: 'arm',
};

const DB_CONTAINER_NAME = /(?:^|[-_])(?:db|postgres|postgresql|mysql|mariadb|mongo|mongodb|redis|valkey)(?:$|[-_\d])/i;
const LIFECYCLE_ACTIONS = new Set(['start', 'stop', 'restart', 'install', 'update', 'restore', 'reset']);

function hasDocker(docker: Dockerode | undefined): docker is Dockerode {
  return Boolean(docker && typeof docker.listContainers === 'function' && typeof docker.getContainer === 'function');
}

function validTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.startsWith('0001-')) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? new Date(parsed).toISOString() : null;
}

function safeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function safeNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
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

async function readContainerLog(docker: Dockerode, id: string, tty: boolean, signal: AbortSignal): Promise<string> {
  const raw = await bounded(signal, (abort) => readBoundedLog(docker, id, 0, abort, LOG_TAIL_LINES));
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

function splitComposeLogs(text: string, containers: { name: string; service: string | null }[]): Map<string, string> {
  const byName = new Map<string, string[]>();
  const serviceToNames = new Map<string, string[]>();
  for (const item of containers) {
    byName.set(item.name, []);
    if (item.service) {
      const list = serviceToNames.get(item.service) ?? [];
      list.push(item.name);
      serviceToNames.set(item.service, list);
    }
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^([\w.-]+)\s+\|\s?(.*)$/.exec(line);
    if (!match) continue;
    const prefix = match[1] ?? '';
    const content = match[2] ?? '';
    if (byName.has(prefix)) {
      byName.get(prefix)?.push(content);
      continue;
    }
    const stripped = prefix.replace(/-\d+$/, '');
    const exact = serviceToNames.get(prefix) ?? serviceToNames.get(stripped);
    if (exact?.length) {
      for (const name of exact) byName.get(name)?.push(content);
      continue;
    }
    for (const item of containers) {
      if (item.name === prefix || (item.service && prefix.endsWith(`-${item.service}-1`))) {
        byName.get(item.name)?.push(content);
      }
    }
  }
  return new Map([...byName.entries()].map(([name, lines]) => [name, lines.join('\n')]));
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

function isContainerFailing(c: ContainerDiagnosis): boolean {
  if (c.finishedHelper) return false;
  if (c.state !== 'running') return true;
  if (c.oomKilled === true) return true;
  if (c.health.status === 'unhealthy' || c.health.status === 'starting') return true;
  if (typeof c.restartCount === 'number' && c.restartCount >= 3 && c.exitCode !== null && c.exitCode !== 0) return true;
  return false;
}

function isTelemetryUnhealthy(c: ContainerReading): boolean {
  if (c.finished) return false;
  if (c.state !== 'running') return true;
  if (c.readiness?.oomKilled === true) return true;
  if (c.health === 'unhealthy' || c.health === 'starting') return true;
  return false;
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

function stoppedOnPurpose(tasks: TaskRecord[], urn: string, app: Input | null) {
  if (app?.status !== 'stopped') return false;
  const latest = appTasks(tasks, urn, app)
    .filter((task) => LIFECYCLE_ACTIONS.has(task.action ?? ''))
    .sort((a, b) => taskTimestampMs(b) - taskTimestampMs(a))[0];
  return latest?.action === 'stop' && latest.status === 'succeeded';
}

function lastFailedTaskFor(tasks: TaskRecord[], urn: string, privateText?: (text: string) => string): FailedTaskInfo | undefined {
  const appTasks = tasks.filter((task) => task.appUrn === urn);
  const failed = appTasks
    .filter((task) => task.status === 'failed' || task.status === 'interrupted')
    .sort((a, b) => taskTimestampMs(b) - taskTimestampMs(a));
  const latest = failed[0];
  if (!latest) return undefined;
  const latestTime = taskTimestampMs(latest);
  const superseded = appTasks.some(
    (task) => task.status === 'succeeded' && LIFECYCLE_ACTIONS.has(task.action ?? '') && taskTimestampMs(task) > latestTime,
  );
  const error = latest.error ? truncate(redactDiagnosticText(latest.error, privateText), MAX_TASK_ERROR_CHARS) : undefined;
  const rawLog = latest.log ? redactDiagnosticText(latest.log, privateText) : '';
  return {
    summary: {
      id: latest.id,
      action: latest.action ?? 'unknown',
      status: latest.status ?? 'failed',
      ...(latest.phase ? { phase: latest.phase } : {}),
      at: validTimestamp(latest.finishedAt ?? latest.updatedAt ?? latest.createdAt) ?? 'unknown',
      reason: error ?? 'unknown',
    },
    current: !superseded,
    rawError: error ?? '',
    rawLog,
  };
}

function findMatchingLines(sources: { label: string; text: string }[], pattern: RegExp, limit = 2): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const raw of source.text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || !pattern.test(line)) continue;
      const cleaned = truncate(line.replace(TIMESTAMP_PREFIX, '').trim() || line, MAX_LINE_CHARS);
      const entry = `${source.label}: ${cleaned}`;
      if (seen.has(entry)) continue;
      seen.add(entry);
      found.push(entry);
      if (found.length >= limit) return found;
    }
  }
  return found;
}

function detectCauses(params: {
  urn: string;
  app: Input | null;
  info: InstalledApp['info'];
  containers: RawContainerEvidence[];
  failedTask?: FailedTaskInfo;
  load: SystemLoad | null;
  privateText?: (text: string) => string;
}): Cause[] {
  const { urn, app, info, containers, failedTask, load, privateText } = params;
  const isCustom = urn.endsWith(':_user');
  const isUmbrel = info.catalog_format === 'umbrel';
  const causes = new Map<CauseCode, Cause>();
  const addCause = (code: CauseCode, summary: string, evidence: string[], next: string) => {
    if (!evidence.length) return;
    const existing = causes.get(code);
    if (existing) {
      for (const item of evidence) {
        if (!existing.evidence.includes(item) && existing.evidence.length < 4) existing.evidence.push(item);
      }
      return;
    }
    causes.set(code, { code, summary, evidence: evidence.slice(0, 4), next });
  };

  const failingContainers = containers.filter((item) => item.failing);
  const useFailedTask = Boolean(failedTask?.current && (failingContainers.length > 0 || app?.status !== 'running'));

  const textSources: { label: string; text: string }[] = [];
  if (useFailedTask && failedTask?.rawError) textSources.push({ label: `task (${failedTask.summary.action})`, text: failedTask.rawError });
  if (useFailedTask && failedTask?.rawLog) textSources.push({ label: `task log (${failedTask.summary.action})`, text: failedTask.rawLog });
  for (const item of containers) {
    const label = item.container.service ?? item.container.name;
    if (item.stateError) textSources.push({ label, text: redactDiagnosticText(item.stateError, privateText) });
    if (item.container.health.lastOutput) textSources.push({ label: `${label} healthcheck`, text: item.container.health.lastOutput });
    if (item.rawLog) textSources.push({ label, text: redactDiagnosticText(item.rawLog, privateText) });
  }

  const oomEvidence: string[] = [];
  for (const { container } of containers) {
    if (container.oomKilled === true) {
      const limitText = container.memory.limitBytes !== null ? `, limit ${Math.round(container.memory.limitBytes / (1024 * 1024))} MiB` : '';
      oomEvidence.push(`${container.service ?? container.name}: killed by OOM (exit code ${container.exitCode ?? 'unknown'}${limitText})`);
    }
  }
  const oomLogEvidence = findMatchingLines(
    textSources,
    /\b(?:out of memory|oom[- ]?kill(?:ed|er)?|cannot allocate memory|javascript heap out of memory|OutOfMemoryError|MemoryError|std::bad_alloc|fatal error: runtime: out of memory)\b/i,
  );
  if (oomEvidence.length || oomLogEvidence.length) {
    addCause(
      'out_of_memory',
      oomEvidence.length ? 'A container was killed for running out of memory.' : 'The app reported a memory allocation failure.',
      [...oomEvidence, ...oomLogEvidence],
      'set_app_overrides',
    );
  }

  const portEvidence = findMatchingLines(
    textSources,
    /(?:address already in use|port is already allocated|Port \d+ is already in use|EADDRINUSE|Bind for [^:\s]+:\d+ failed)/i,
  );
  if (portEvidence.length) {
    addCause(
      'port_in_use',
      'The port this app needs is already in use by another app or service.',
      portEvidence,
      isCustom ? 'set_app_overrides' : 'change_app_settings',
    );
  }

  const diskLogEvidence = findMatchingLines(
    textSources,
    /(?:no space left on device|ENOSPC|disk full|disk quota exceeded|EDQUOT|database or disk is full)/i,
  );
  const diskLoadEvidence: string[] = [];
  if (
    load &&
    typeof load.percentUsed === 'number' &&
    load.percentUsed >= 99 &&
    (failingContainers.length > 0 || app?.status !== 'running' || useFailedTask)
  ) {
    const sizeText =
      typeof load.diskUsed === 'number' && typeof load.diskSize === 'number' && load.diskSize > 0 ? ` (${load.diskUsed}/${load.diskSize} GB)` : '';
    diskLoadEvidence.push(`server disk is ${load.percentUsed}% full${sizeText}`);
  }
  if (diskLogEvidence.length || diskLoadEvidence.length) {
    addCause(
      'disk_full',
      'The disk is full or close to capacity. Check the affected filesystem and quotas.',
      [...diskLogEvidence, ...diskLoadEvidence],
      'disk_use',
    );
  }

  const archEvidence = findMatchingLines(
    textSources,
    /(?:exec format error|no matching manifest for linux\/(?:arm64|amd64|arm)|requested image's platform \([^)]+\) does not match|does not match the specified platform|cannot execute binary file: Exec format error)/i,
  );
  for (const { container, rawLog } of containers) {
    if (container.exitCode === 132 && /illegal instruction|sigill/i.test(rawLog)) {
      archEvidence.push(`${container.service ?? container.name}: exited with code 132 (SIGILL, illegal instruction)`);
    }
  }
  const hostArch = ARCH_MAP[process.arch];
  const supportedArch = Array.isArray(info.supported_architectures)
    ? info.supported_architectures.filter((item): item is string => typeof item === 'string')
    : [];
  if (
    hostArch &&
    supportedArch.length > 0 &&
    !supportedArch.includes(hostArch) &&
    (failingContainers.length > 0 || app?.status !== 'running' || useFailedTask)
  ) {
    archEvidence.push(`app supports ${supportedArch.join(', ')}, server architecture is ${hostArch}`);
  }
  if (archEvidence.length) {
    addCause('wrong_architecture', 'The container image does not match this server CPU architecture.', archEvidence, 'get_app');
  }

  const imageEvidence = findMatchingLines(
    textSources,
    /(?:manifest for .+ not found|manifest unknown|pull access denied for|repository does not exist|no such image|failed to resolve reference|image .+ not found)/i,
  );
  if (imageEvidence.length) {
    addCause(
      'image_not_found',
      'A container image could not be found or pulled from its registry.',
      imageEvidence,
      app ? (isCustom ? 'set_app_overrides' : 'update_app') : 'get_app',
    );
  }

  const missingVarEvidence = findMatchingLines(
    textSources,
    /(?:(?:missing|unset|empty|undefined)\s+(?:required\s+)?(?:env(?:ironment)?\s+)?var(?:iable)?|(?:env(?:ironment)?\s+variable|variable|setting|option)\s+['"`]?[A-Z][A-Z0-9_]{1,}['"`]?\s+(?:is\s+)?(?:required|not set|missing|must be set|cannot be empty|is empty)|['"`]?[A-Z][A-Z0-9_]{2,}['"`]?\s+(?:environment\s+variable\s+)?(?:is\s+not\s+set|must\s+be\s+set|is\s+required|is\s+missing|cannot\s+be\s+empty|is\s+empty|not\s+defined)|required\s+env(?:ironment)?\s+var(?:iable)?|KeyError:\s*['"][A-Z][A-Z0-9_]{2,}['"]|you must specify\s+[A-Z][A-Z0-9_]{2,})/i,
  );
  if (!isUmbrel && app && isRecord(app.config) && (failingContainers.length > 0 || app.status !== 'running')) {
    const missingFields = (info.form_fields ?? [])
      .filter((field) => field.required === true && field.type !== 'random' && field.default === undefined)
      .filter((field) => {
        const value = (app.config as Input)[field.env_variable];
        return value === undefined || value === null || value === '';
      })
      .map((field) => field.env_variable);
    if (missingFields.length) {
      missingVarEvidence.push(`required app setting(s) not set: ${missingFields.join(', ')}`);
    }
  }
  if (missingVarEvidence.length) {
    addCause(
      'missing_variable',
      'A required environment variable or app setting is missing.',
      missingVarEvidence,
      isCustom ? 'set_app_overrides' : 'change_app_settings',
    );
  }

  const permEvidence = findMatchingLines(
    textSources,
    /(?:permission denied|EACCES|EPERM|operation not permitted|read-only file system|EROFS|is not writable|AccessDeniedException)/i,
  );
  for (const { container } of containers) {
    if (container.health.lastCheckIssue === 'permission') {
      permEvidence.push(`${container.service ?? container.name}: healthcheck failed with permission denied`);
    }
  }
  if (permEvidence.length) {
    addCause('permission_denied', 'A container lacks permission to read or write a required folder or file.', permEvidence, 'set_app_overrides');
  }

  const dbEvidence = findMatchingLines(
    textSources,
    /(?:(?:postgres(?:ql)?|mysql|mariadb|mongo(?:db)?|redis|valkey|database|\bdb\b).{0,80}(?:connection refused|ECONNREFUSED|could not connect|unable to connect|cannot connect|can't connect|timed? out|ETIMEDOUT|host not found|ENOTFOUND|EAI_AGAIN|no such host|unreachable|not ready|failed to connect)|(?:connection refused|ECONNREFUSED|could not connect|unable to connect|cannot connect|can't connect|failed to connect|ENOTFOUND|EAI_AGAIN|no such host).{0,80}(?:postgres(?:ql)?|mysql|mariadb|mongo(?:db)?|redis|valkey|database|\bdb\b|:(?:5432|3306|27017|6379)\b)|SQLSTATE\[HY000\]\s*\[2002\]|OperationalError:.*(?:could not connect|Connection refused|Can't connect to MySQL))/i,
  );
  const failingDbContainers = failingContainers.filter(({ container }) => DB_CONTAINER_NAME.test(container.service ?? container.name));
  if (failingDbContainers.length) {
    const appConnRefused = findMatchingLines(
      containers
        .filter((item) => !failingDbContainers.includes(item))
        .map((item) => ({ label: item.container.service ?? item.container.name, text: redactDiagnosticText(item.rawLog, privateText) })),
      /(?:connection refused|ECONNREFUSED|could not connect|unable to connect|timed? out|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|no such host)/i,
    );
    if (appConnRefused.length) {
      for (const db of failingDbContainers) {
        dbEvidence.push(
          `${db.container.service ?? db.container.name}: database container is ${db.container.state}${db.container.health.status === 'unhealthy' ? ' (unhealthy)' : ''}`,
        );
      }
      dbEvidence.push(...appConnRefused);
    }
  }
  if (dbEvidence.length) {
    addCause('database_unreachable', 'The app cannot reach its database.', dbEvidence, 'control_app');
  }

  const healthEvidence: string[] = [];
  for (const { container, rawLog } of containers) {
    if (container.finishedHelper || container.state !== 'running') continue;
    const unhealthy =
      container.health.status === 'unhealthy' || (container.health.status === 'starting' && (container.health.failingStreak ?? 0) >= 3);
    if (!unhealthy) continue;
    const label = container.service ?? container.name;
    if (
      container.health.healthcheckPort !== undefined &&
      container.health.configuredPort !== undefined &&
      container.health.healthcheckPort !== container.health.configuredPort
    ) {
      healthEvidence.push(
        `${label}: container is running, but healthcheck probes port ${container.health.healthcheckPort} while PORT is ${container.health.configuredPort}`,
      );
      continue;
    }
    if (container.health.lastCheckIssue === 'command-missing') {
      healthEvidence.push(
        `${label}: container is running, but healthcheck command is missing (${container.health.lastOutput ?? 'command not found'})`,
      );
      continue;
    }
    if (container.health.lastCheckIssue === 'http-auth') {
      healthEvidence.push(`${label}: container is running and answering HTTP, but healthcheck received unauthorized/forbidden`);
      continue;
    }
    if (container.health.lastCheckIssue === 'http-error' && (container.restartCount === 0 || container.restartCount === 'unknown')) {
      healthEvidence.push(
        `${label}: container is running and answering HTTP, but healthcheck received an HTTP error (${container.health.lastOutput ?? `exit ${container.health.lastCheckExitCode ?? 'unknown'}`})`,
      );
      continue;
    }
    if (
      (container.restartCount === 0 || container.restartCount === 'unknown') &&
      /(?:listening on|server (?:started|running|listening)|ready to accept|started on port|uvicorn running on|serving http)/i.test(rawLog)
    ) {
      healthEvidence.push(
        `${label}: container is running and logs show it is listening, but healthcheck fails (${container.health.lastOutput ?? container.health.lastCheckIssue ?? `exit ${container.health.lastCheckExitCode ?? 'unknown'}`})`,
      );
    }
  }
  if (healthEvidence.length) {
    addCause(
      'healthcheck_wrong',
      'The container is running but its health check failed. Check the probe and the application response.',
      healthEvidence,
      'set_app_overrides',
    );
  }

  if (!causes.size) {
    for (const { container } of failingContainers) {
      const label = container.service ?? container.name;
      if (container.exitCode === 126 || container.exitCode === 127) {
        addCause(
          'command_not_found',
          'A container startup command could not be found or executed.',
          [`${label}: exited with code ${container.exitCode} (${container.exitMeaning ?? 'command not found'})`],
          'set_app_overrides',
        );
      } else if (container.exitCode === 1) {
        addCause('container_crash', 'The container exited with an application error.', [`${label}: exit code 1`], 'get_app_logs');
      } else if (container.exitCode === 139 || container.exitCode === 134) {
        addCause(
          'container_crash',
          'A container process crashed unexpectedly.',
          [`${label}: exited with code ${container.exitCode} (${container.exitMeaning ?? 'crash'})`],
          'control_app',
        );
      }
    }
  }

  return [...causes.values()].sort((a, b) => CAUSE_PRIORITY[a.code] - CAUSE_PRIORITY[b.code]);
}

async function inspectAppContainers(params: {
  urn: string;
  docker: Dockerode | undefined;
  telemetry: ContainerReading[];
  signal: AbortSignal;
  privateText?: (text: string) => string;
}): Promise<{ containers: RawContainerEvidence[]; omitted: number; unavailable: boolean }> {
  const { urn, docker, telemetry, signal, privateText } = params;
  const telemetryById = new Map(telemetry.map((item) => [item.id, item]));
  const ids = new Map<string, { id: string; name: string; service: string | null; state: string }>();

  let unavailable = false;
  if (hasDocker(docker)) {
    const listed = await bounded(signal, (abort) => appContainers(docker, urn as AppUrn, abort)).catch(() => null);
    unavailable = !listed;
    for (const info of listed?.own ?? []) {
      if (!ids.has(info.Id)) {
        ids.set(info.Id, {
          id: info.Id,
          name: info.Names[0]?.replace(/^\//, '') ?? info.Id.slice(0, 12),
          service: info.Labels?.['com.docker.compose.service'] ?? null,
          state: info.State ?? 'unknown',
        });
      }
    }
  } else {
    for (const item of telemetry) ids.set(item.id, { id: item.id, name: item.name, service: item.service, state: item.state });
  }

  const all = [...ids.values()].sort((a, b) => a.name.localeCompare(b.name));
  const selected = all.slice(0, MAX_CONTAINERS);
  const omitted = all.length - selected.length;

  const inspections = new Map<string, Dockerode.ContainerInspectInfo | null>();
  if (hasDocker(docker) && selected.length) {
    await runPool(selected, CONCURRENCY, async (item) => {
      const inspected = await bounded(signal, (abortSignal) => docker.getContainer(item.id).inspect({ abortSignal })).catch(() => null);
      inspections.set(item.id, inspected);
    });
  }

  const validInspections = [...inspections.values()].filter((item): item is Dockerode.ContainerInspectInfo => item !== null);
  const awaited = awaitedHelpers(validInspections.map((item) => item.Config?.Labels));
  const secrets: Record<string, string> = {};
  let secretIndex = 0;
  for (const item of validInspections) {
    for (const entry of item.Config?.Env ?? []) {
      const end = entry.indexOf('=');
      if (end > 0 && privateName(entry.slice(0, end))) secrets[`secret${secretIndex++}`] = entry.slice(end + 1);
    }
  }
  const mask = (text: string) => hideSecrets(text, secrets);

  const results: RawContainerEvidence[] = selected.map((item) => {
    const reading = telemetryById.get(item.id);
    const inspect = inspections.get(item.id) ?? null;
    const unreadable = hasDocker(docker) && inspect === null;

    const state = inspect?.State?.Status ?? reading?.state ?? item.state ?? 'unknown';
    const since =
      state === 'exited' || state === 'dead'
        ? (validTimestamp(inspect?.State?.FinishedAt) ?? validTimestamp(inspect?.State?.StartedAt) ?? 'unknown')
        : (validTimestamp(inspect?.State?.StartedAt) ?? 'unknown');

    const oomKilled =
      typeof inspect?.State?.OOMKilled === 'boolean'
        ? inspect.State.OOMKilled
        : typeof reading?.readiness?.oomKilled === 'boolean'
          ? reading.readiness.oomKilled
          : null;

    const rawExitCode = safeInt(inspect?.State?.ExitCode);
    const showExitCode = rawExitCode !== null && (state !== 'running' || rawExitCode !== 0 || oomKilled === true);
    const exitCode = showExitCode ? rawExitCode : null;
    const exitMeaning = exitCodeMeaning(exitCode, oomKilled);

    const restartCount = safeInt(inspect?.RestartCount) ?? safeInt(reading?.readiness?.restartCount) ?? ('unknown' as const);

    const dockerHealth = inspect?.State?.Health;
    const lastCheck = Array.isArray(dockerHealth?.Log) ? dockerHealth.Log.at(-1) : undefined;
    const healthStatus =
      dockerHealth?.Status === 'healthy' || dockerHealth?.Status === 'unhealthy' || dockerHealth?.Status === 'starting'
        ? dockerHealth.Status
        : inspect
          ? 'not-configured'
          : (reading?.health ?? 'unknown');

    const lastOutputRaw = typeof lastCheck?.Output === 'string' && lastCheck.Output.trim() ? lastCheck.Output : undefined;
    const lastOutput = lastOutputRaw ? truncate(redactDiagnosticText(mask(lastOutputRaw), privateText), MAX_HEALTH_OUTPUT_CHARS) : undefined;
    const lastCheckExitCode = safeInt(lastCheck?.ExitCode) ?? safeInt(reading?.readiness?.lastCheckExitCode);
    const lastCheckAt = validTimestamp(lastCheck?.End) ?? validTimestamp(reading?.readiness?.lastCheckAt);
    const failingStreak = safeInt(dockerHealth?.FailingStreak) ?? safeInt(reading?.readiness?.failingStreak);
    const readiness = inspect?.State ? containerReadiness(inspect) : reading?.readiness;
    const lastCheckIssue = readiness?.lastCheckIssue;
    const healthcheckPort = readiness?.healthcheckPort ?? null;
    const configuredPort = readiness?.configuredPort ?? null;

    const health: ContainerHealth = {
      status: healthStatus,
      ...(failingStreak !== null && failingStreak > 0 ? { failingStreak } : {}),
      ...(lastCheckExitCode !== null && (healthStatus === 'starting' || healthStatus === 'unhealthy') ? { lastCheckExitCode } : {}),
      ...(lastCheckAt ? { lastCheckAt } : {}),
      ...(lastOutput ? { lastOutput } : {}),
      ...(lastCheckIssue ? { lastCheckIssue } : {}),
      ...(healthcheckPort !== null ? { healthcheckPort } : {}),
      ...(configuredPort !== null ? { configuredPort } : {}),
    };

    const inspectMemoryLimit = safeNonNegative(inspect?.HostConfig?.Memory);
    const limitBytes = safeNonNegative(reading?.memoryLimitBytes) ?? (inspectMemoryLimit && inspectMemoryLimit > 0 ? inspectMemoryLimit : null);
    const usedBytes = safeNonNegative(reading?.memoryBytes);

    const finishedHelper = reading?.finished === true || (inspect !== null && hasFinished(inspect, awaited)) ? (true as const) : undefined;

    const container: ContainerDiagnosis = {
      id: item.id,
      name: item.name,
      service: inspect?.Config?.Labels?.['com.docker.compose.service'] ?? item.service,
      state,
      since,
      exitCode,
      exitMeaning,
      restartCount,
      oomKilled,
      health,
      memory: { usedBytes, limitBytes },
      ...(finishedHelper ? { finishedHelper } : {}),
      ...(unreadable ? { unreadable: true as const } : {}),
    };

    return {
      container,
      failing: isContainerFailing(container),
      rawLog: '',
      mask,
      stateError: typeof inspect?.State?.Error === 'string' ? mask(inspect.State.Error) : '',
      tty: inspect?.Config?.Tty === true,
    };
  });

  return { containers: results, omitted, unavailable };
}

async function diagnoseOne(
  urn: string,
  api: AgentApi,
  logs: (lines: number, app?: AppUrn) => Promise<{ text: string; truncated: boolean }>,
  deps: DiagnosisDeps,
  protect?: (text: string) => string,
) {
  const signal = deps.signal;
  const [found, telemetry, tasksResponse, load, network] = await Promise.all([
    api.get('/apps/:urn', { urn }) as Promise<InstalledApp>,
    (api.get('/system/containers') as Promise<ContainerTelemetry>).catch(() => null),
    (api.get('/tasks') as Promise<{ tasks?: TaskRecord[] }>).catch(() => null),
    (api.get('/system/load') as Promise<SystemLoad>).catch(() => null),
    appNetwork(api),
  ]);

  const tasks = Array.isArray(tasksResponse?.tasks) ? tasksResponse.tasks : [];
  const privateText = maskSettings(found.app?.config, protect);
  const failedTask = lastFailedTaskFor(appTasks(tasks, urn, found.app), urn, privateText);
  const { addresses } = destinations(found, { ...network, tasks: new Map() });
  if (stoppedOnPurpose(tasks, urn, found.app))
    return {
      app: urn,
      name: found.info.name,
      status: 'stopped',
      intentional: true,
      healthy: null,
      summary: 'The last stop request succeeded.',
      addresses,
      containers: [],
      causes: [],
    };
  if (!found.app || found.app.status === 'missing') {
    const causes = detectCauses({ urn, app: null, info: found.info, containers: [], failedTask, load, privateText });
    return {
      app: urn,
      name: String(found.info.name ?? urn),
      installed: false,
      status: 'not_installed',
      healthy: false,
      summary: failedTask ? `This app is not installed. The last ${failedTask.summary.action} task failed.` : 'This app is not installed.',
      containers: [],
      ...(failedTask ? { lastFailedTask: failedTask.summary } : {}),
      causes,
      ...(causes[0]?.next ? { next: causes[0].next } : {}),
    };
  }

  const appTelemetry = telemetry?.available ? telemetry.containers.filter((item) => item.appUrn === urn) : [];
  const { containers, omitted, unavailable } = await inspectAppContainers({
    urn,
    docker: deps.docker,
    telemetry: appTelemetry,
    signal,
    privateText,
  });

  const failing = containers.filter((item) => item.failing).slice(0, MAX_FAILING_LOGS);
  if (failing.length) {
    if (hasDocker(deps.docker)) {
      await runPool(failing, CONCURRENCY, async (item) => {
        try {
          const text = item.mask(await readContainerLog(deps.docker as Dockerode, item.container.id, item.tty, signal));
          item.rawLog = text;
          const lines = extractErrorLines(text, privateText);
          if (lines.length) item.container.errorLines = lines;
        } catch {
          item.container.logsUnavailable = true;
        }
      });
    } else {
      const snapshot = await logs(LOG_TAIL_LINES, urn as AppUrn).catch(() => null);
      if (snapshot?.text) {
        const split = splitComposeLogs(
          snapshot.text,
          containers.map(({ container }) => ({ name: container.name, service: container.service })),
        );
        for (const item of failing) {
          const text = split.get(item.container.name) || (failing.length === 1 ? snapshot.text : '');
          item.rawLog = text;
          const lines = extractErrorLines(text, privateText);
          if (lines.length) item.container.errorLines = lines;
        }
      } else {
        for (const item of failing) item.container.logsUnavailable = true;
      }
    }
  }

  const appStatus = String(found.app.status ?? 'unknown');
  const pendingRestart = found.app.pendingRestart === true;
  const activeContainers = containers.filter(({ container }) => !container.finishedHelper);
  const missingContainers =
    appStatus === 'running' &&
    activeContainers.length === 0 &&
    (hasDocker(deps.docker) ? !unavailable : telemetry?.available === true && telemetry.omitted === 0);
  const hasFailingContainer = failing.length > 0;
  const causes =
    appStatus === 'running' && !pendingRestart && !hasFailingContainer && !missingContainers
      ? []
      : detectCauses({ urn, app: found.app, info: found.info, containers, failedTask, load, privateText });
  const partial =
    unavailable ||
    omitted > 0 ||
    containers.some((item) => item.container.unreadable) ||
    (!hasDocker(deps.docker) && (!telemetry?.available || !!telemetry.omitted));
  const healthy = appStatus === 'running' && !pendingRestart && !hasFailingContainer && !missingContainers && causes.length === 0 && !partial;

  const notes: string[] = [];
  if (partial) notes.push('Some containers could not be checked.');
  if (omitted > 0) notes.push(`${omitted} additional container(s) omitted.`);
  if (missingContainers) notes.push('App status is running, but no running containers were found.');

  let summary: string;
  if (healthy) {
    const anyChecked = activeContainers.some(({ container }) => container.health.status === 'healthy');
    summary = anyChecked
      ? 'The containers are running and configured health checks pass.'
      : 'The containers are running. No health checks are configured.';
  } else if (causes[0]) {
    summary = causes[0].summary;
  } else if (partial && !hasFailingContainer) {
    summary = 'Orbis could not verify the container state. Try again when Docker responds.';
  } else if (appStatus === 'stopped') {
    summary = 'The app is stopped.';
  } else if (pendingRestart) {
    summary = 'The app is running but needs a restart to apply saved settings.';
  } else if (missingContainers) {
    summary = 'The app is marked running, but no containers are present.';
  } else if (hasFailingContainer) {
    summary = `${failing.length} container(s) are not healthy, but logs and state do not prove a specific cause.`;
  } else {
    summary = `The app is in state "${appStatus}".`;
  }

  const next = healthy
    ? undefined
    : (causes[0]?.next ?? (appStatus === 'stopped' || pendingRestart || missingContainers ? 'control_app' : 'get_app_logs'));

  return {
    app: urn,
    name: String(found.info.name ?? urn),
    status: appStatus,
    ...(pendingRestart ? { pendingRestart: true } : {}),
    healthy: partial && !hasFailingContainer ? null : healthy,
    summary,
    addresses,
    ...(partial && { partial }),
    containers: containers.map(({ container }) => container),
    ...(failedTask ? { lastFailedTask: failedTask.summary } : {}),
    causes,
    ...(next ? { next } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

async function diagnoseOverview(api: AgentApi, deps: DiagnosisDeps, protect?: (text: string) => string) {
  const signal = deps.signal;
  const [installedRes, telemetry, tasksResponse, load, network] = await Promise.all([
    api.get('/apps/installed') as Promise<{ installed: InstalledApp[] }>,
    (api.get('/system/containers') as Promise<ContainerTelemetry>).catch(() => null),
    (api.get('/tasks') as Promise<{ tasks?: TaskRecord[] }>).catch(() => null),
    (api.get('/system/load') as Promise<SystemLoad>).catch(() => null),
    appNetwork(api),
  ]);

  const installed = Array.isArray(installedRes?.installed) ? installedRes.installed : [];
  const tasks = Array.isArray(tasksResponse?.tasks) ? tasksResponse.tasks : [];
  const containersByApp = new Map<string, ContainerReading[]>();
  if (telemetry?.available) {
    for (const item of telemetry.containers) {
      if (!item.appUrn) continue;
      const list = containersByApp.get(item.appUrn) ?? [];
      list.push(item);
      containersByApp.set(item.appUrn, list);
    }
  }

  const stops = installed.filter(({ app, info }) => stoppedOnPurpose(tasks, String(info.urn), app));
  const stopped = stops.slice(0, MAX_OVERVIEW_APPS).map((found) => ({
    app: found.info.urn,
    name: found.info.name,
    intentional: true,
    addresses: destinations(found, { ...network, tasks: new Map() }).addresses,
  }));
  const result = { stopped, stoppedCount: stops.length };
  const unhealthyApps = installed.filter(({ app, info }) => {
    if (!app || stoppedOnPurpose(tasks, String(info.urn), app)) return false;
    const urn = String(info.urn ?? '');
    if (app.status !== 'running' || app.pendingRestart === true) return true;
    const list = containersByApp.get(urn) ?? [];
    if (list.some(isTelemetryUnhealthy)) return true;
    if (telemetry?.available && telemetry.omitted === 0 && list.length === 0) return true;
    return false;
  });

  if (!unhealthyApps.length) {
    return {
      ...result,
      healthy: !telemetry?.available || telemetry.omitted ? null : true,
      summary: installed.length
        ? !telemetry?.available || telemetry.omitted
          ? 'Some containers could not be checked.'
          : stopped.length
            ? 'No faults detected. Some apps were stopped by request.'
            : 'All installed apps are healthy.'
        : 'No apps are installed.',
      installedCount: installed.length,
      unhealthyCount: 0,
      unhealthy: [],
      ...(telemetry && !telemetry.available ? { notes: ['Container telemetry is unavailable.'] } : {}),
    };
  }

  const selected = unhealthyApps.slice(0, MAX_OVERVIEW_APPS);
  const omitted = unhealthyApps.length - selected.length;

  const entries = await runPool(selected, CONCURRENCY, async ({ app, info, metadata }, index) => {
    const urn = String(info.urn ?? '');
    const appStatus = String(app?.status ?? 'unknown');
    const pendingRestart = app?.pendingRestart === true;
    const appTelemetry = containersByApp.get(urn) ?? [];
    const privateText = maskSettings(app?.config, protect);
    const failedTask = lastFailedTaskFor(appTasks(tasks, urn, app), urn, privateText);

    const { containers } = await inspectAppContainers({
      urn,
      docker: hasDocker(deps.docker) && index < MAX_OVERVIEW_INSPECT ? deps.docker : undefined,
      telemetry: appTelemetry,
      signal,
      privateText,
    });

    const causes = detectCauses({ urn, app, info, containers, failedTask, load, privateText });
    const problemContainers = containers
      .filter(({ failing }) => failing)
      .map(({ container }) => ({
        name: container.name,
        service: container.service,
        state: container.state,
        ...(container.exitCode !== null ? { exitCode: container.exitCode, exitMeaning: container.exitMeaning } : {}),
        ...(container.oomKilled === true ? { oomKilled: true } : {}),
        ...(typeof container.restartCount === 'number' && container.restartCount > 0 ? { restartCount: container.restartCount } : {}),
        health: container.health.status,
      }));

    const summary =
      causes[0]?.summary ??
      (appStatus === 'stopped'
        ? 'App is stopped.'
        : pendingRestart
          ? 'Restart needed to apply saved settings.'
          : problemContainers.length
            ? `${problemContainers.length} container(s) unhealthy or not running.`
            : `App is in state "${appStatus}".`);

    const next = causes[0]?.next ?? (appStatus === 'stopped' || pendingRestart ? 'control_app' : 'diagnose_app');

    return {
      app: urn,
      name: String(info.name ?? urn),
      status: appStatus,
      addresses: destinations({ app, info, metadata }, { ...network, tasks: new Map() }).addresses,
      ...(pendingRestart ? { pendingRestart: true } : {}),
      summary,
      ...(problemContainers.length ? { containers: problemContainers } : {}),
      ...(failedTask ? { lastFailedTask: failedTask.summary } : {}),
      ...(causes.length ? { causes: causes.slice(0, 2) } : {}),
      next,
    };
  });

  return {
    healthy: false,
    installedCount: installed.length,
    ...result,
    unhealthyCount: unhealthyApps.length,
    unhealthy: entries,
    ...(omitted > 0 ? { omitted } : {}),
    ...(telemetry && !telemetry.available ? { notes: ['Container telemetry is unavailable.'] } : {}),
  };
}

export const diagnosisTools: Record<string, Tool> = {
  diagnose_app: {
    access: 'view',
    title: 'Diagnose an app',
    description:
      'Diagnose why an app or its containers fail, restart or stay stopped: addresses, container states, exit codes, health checks, memory, last failed task, redacted error log lines, ranked causes with evidence and the next tool to fix it. Omit app for a short list of all unhealthy or stopped apps.',
    input: { app: appInput },
    run: async (input, { api, logs, docker, privateText }) => {
      const signal = AbortSignal.timeout(OVERALL_TIMEOUT_MS);
      const deps = { docker, signal };
      try {
        return await interruptible<unknown>(signal, () =>
          typeof input.app === 'string' ? diagnoseOne(input.app, api, logs, deps, privateText) : diagnoseOverview(api, deps, privateText),
        );
      } catch (error) {
        if (signal.aborted) throw new ToolError('Orbis could not finish checking the containers in time. Try a single app or read list_apps.');
        throw error;
      }
    },
  },
};
