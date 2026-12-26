import { type } from 'arktype';
import { arkAppUrn } from '../types/app-urn.js';

export const taskActionSchema = type.enumerated(
  'start',
  'stop',
  'install',
  'uninstall',
  'reset',
  'restart',
  'generate_env',
  'backup',
  'restore',
  'update',
);
export const taskStatusSchema = type.enumerated('queued', 'running', 'cancelling', 'cancelled', 'succeeded', 'failed', 'interrupted', 'unconfirmed');
export const taskPhaseSchema = type.enumerated(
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
);
const shortText = type('string').moreThanLength(0).atMostLength(64);
export const taskErrorLimit = 600;
export const taskLogLimit = 3000;
const timestamp = type('string').narrow((value) => Number.isFinite(Date.parse(value)));

export const taskRecordSchema = type({
  id: 'string.uuid',
  appUrn: arkAppUrn,
  displayName: type('string').moreThanLength(0).lessThanLength(512).optional(),
  action: taskActionSchema,
  status: taskStatusSchema,
  phase: taskPhaseSchema.optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
  startedAt: timestamp.or('null'),
  finishedAt: timestamp.or('null'),
  attentionRevision: type('number.integer >= 0 & number <= 2147483647').optional(),
  cancellable: 'boolean?',
  /** Only while it is known. It is never written to the disk. */
  percent: type('0 <= number <= 100').optional(),
  portChanges: type({ from: 'number', to: 'number' }).or({ dns: 'true' }).array().atMostLength(16).optional(),
  error: type('string').atMostLength(taskErrorLimit).optional(),
  log: type('string').atMostLength(taskLogLimit).optional(),
  server: type({ id: shortText, name: shortText, pairing: shortText }).optional(),
});

export const taskHistorySchema = type({
  // Unfinished tasks are kept beyond the limit.
  tasks: taskRecordSchema.array().atMostLength(2000),
  storage: type.enumerated('persistent', 'unavailable'),
  sampledAt: timestamp,
  retentionDays: '30',
  limit: '300',
});

export type TaskRecord = typeof taskRecordSchema.infer;
export type TaskPhase = typeof taskPhaseSchema.infer;
export type TaskAction = typeof taskActionSchema.infer;
export type TaskHistory = typeof taskHistorySchema.infer;

export const taskAttentionKey = (task: TaskRecord) =>
  ['failed', 'interrupted', 'unconfirmed'].includes(task.status) ? `${task.id}:${task.status}:${task.attentionRevision ?? 0}` : null;
export const taskAttentionKeysSchema = type('string')
  .narrow((key) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:(failed|interrupted|unconfirmed):(?:0|[1-9]\d{0,9})$/i.test(key))
  .array()
  .atMostLength(4096)
  .narrow((keys) => new Set(keys).size === keys.length);
export const taskAttentionLedgerSchema = type({ version: '1', keys: taskAttentionKeysSchema }).onUndeclaredKey('reject');
