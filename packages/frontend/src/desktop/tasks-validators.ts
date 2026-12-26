import type { TaskHistory, TaskRecord } from '@runtipi/common/schemas/task-history';

const ACTIONS = new Set(['start', 'stop', 'install', 'uninstall', 'reset', 'restart', 'generate_env', 'backup', 'restore', 'update']);
const STATUSES = new Set(['queued', 'running', 'cancelling', 'cancelled', 'succeeded', 'failed', 'interrupted', 'unconfirmed']);
const PHASES = new Set([
  'preparing',
  'pulling_images',
  'stopping',
  'backing_up',
  'copying',
  'archiving',
  'saving',
  'migrating',
  'publishing',
  'starting',
  'verifying',
  'committing',
  'recovering',
]);
const UUID_RE = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const ATTENTION_KEY_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:(failed|interrupted|unconfirmed):(?:0|[1-9]\d{0,9})$/i;

const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && (v === '00000000-0000-0000-0000-000000000000' || v === 'ffffffff-ffff-ffff-ffff-ffffffffffff' || UUID_RE.test(v));
const isTimestamp = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const opt = (obj: Record<string, unknown>, key: string, check: (v: unknown) => boolean) => !Object.hasOwn(obj, key) || check(obj[key]);

const isServer = (v: unknown) => {
  const server = v as { id?: unknown; name?: unknown; pairing?: unknown } | null;
  return [server?.id, server?.name, server?.pairing].every((value) => typeof value === 'string' && value.length > 0 && value.length <= 64);
};

function isPortChange(value: unknown) {
  if (!value || typeof value !== 'object') return false;
  return (
    ('dns' in value && value.dns === true) || ('from' in value && typeof value.from === 'number' && 'to' in value && typeof value.to === 'number')
  );
}

function isTaskRecord(v: unknown): v is TaskRecord {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    isUuid(o.id) &&
    typeof o.appUrn === 'string' &&
    opt(o, 'displayName', (value) => typeof value === 'string' && value.length > 0 && value.length < 512) &&
    typeof o.action === 'string' &&
    ACTIONS.has(o.action) &&
    typeof o.status === 'string' &&
    STATUSES.has(o.status) &&
    opt(o, 'phase', (value) => typeof value === 'string' && PHASES.has(value)) &&
    isTimestamp(o.createdAt) &&
    isTimestamp(o.updatedAt) &&
    (o.startedAt === null || isTimestamp(o.startedAt)) &&
    (o.finishedAt === null || isTimestamp(o.finishedAt)) &&
    opt(o, 'attentionRevision', (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2147483647) &&
    opt(o, 'cancellable', (value) => typeof value === 'boolean') &&
    opt(o, 'percent', (value) => typeof value === 'number' && value >= 0 && value <= 100) &&
    opt(o, 'error', (value) => typeof value === 'string' && value.length <= 600) &&
    opt(o, 'log', (value) => typeof value === 'string' && value.length <= 3000) &&
    opt(o, 'portChanges', (value) => Array.isArray(value) && value.length <= 16 && value.every(isPortChange)) &&
    opt(o, 'server', isServer)
  );
}

export function isTaskHistory(v: unknown): v is TaskHistory {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    Array.isArray(o.tasks) &&
    o.tasks.length <= 2000 &&
    o.tasks.every(isTaskRecord) &&
    (o.storage === 'persistent' || o.storage === 'unavailable') &&
    isTimestamp(o.sampledAt) &&
    o.retentionDays === 30 &&
    o.limit === 300
  );
}

export const taskAttentionKey = (task: TaskRecord) =>
  ['failed', 'interrupted', 'unconfirmed'].includes(task.status) ? `${task.id}:${task.status}:${task.attentionRevision ?? 0}` : null;

export function isTaskAttentionLedger(v: unknown): v is { version: 1; keys: string[] } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== 2 || !Object.hasOwn(o, 'version') || !Object.hasOwn(o, 'keys')) return false;
  if (o.version !== 1 || !Array.isArray(o.keys) || o.keys.length > 4096) return false;
  if (new Set(o.keys).size !== o.keys.length) return false;
  return o.keys.every((k) => typeof k === 'string' && ATTENTION_KEY_RE.test(k));
}
